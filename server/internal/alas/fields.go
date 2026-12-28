package alas

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

type Task struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}
type Option struct {
	Label    string `json:"label"`
	Value    any    `json:"value"`
	Selected bool   `json:"selected,omitempty"`
}
type Field struct {
	Name     string   `json:"name"`
	Title    string   `json:"title"`
	Type     string   `json:"type"`
	Value    any      `json:"value"`
	Options  []Option `json:"options,omitempty"`
	Disabled bool     `json:"disabled,omitempty"`
}
type Page struct {
	Config   string  `json:"config"`
	Task     string  `json:"task"`
	Tasks    []Task  `json:"tasks"`
	Fields   []Field `json:"fields"`
	Status   string  `json:"status"`
	Revision string  `json:"revision"`
}

// Value returns the normalized ALAS value without exposing its callback.
func (p Page) Value(key string) any {
	for _, f := range p.Fields {
		if f.Name == key {
			return f.Value
		}
	}
	return nil
}

// TaskAccess only narrows the built-in permissions for a bound account.
type TaskAccess struct {
	Admin  bool
	Hidden []string
}

// Menu reads the native labels and the subset suitable for ordinary users without opening a form.
func (c Client) Menu(ctx context.Context, name string) ([]Task, []Task, error) {
	s, err := c.open(ctx, name)
	if err != nil {
		return nil, nil, err
	}
	defer s.close()
	return append(s.home, s.tasks...), s.available(TaskAccess{}), nil
}

// available excludes tool launchers and instance-wide settings for non-administrators.
func (s *session) available(access TaskAccess) []Task {
	var tasks []Task
	for _, t := range s.tasks {
		switch t.ID {
		case "Daemon", "OpsiDaemon", "EventStory", "IslandProductionPlanner", "Benchmark", "AzurLaneUncensored", "GameManager":
			continue
		}
		if !access.Admin && (slices.Contains(access.Hidden, t.ID) || t.ID == "Alas" || t.ID == "Fpy" || t.ID == "Maa") {
			continue
		}
		for name := range s.pins {
			if strings.HasPrefix(name, t.ID+"_") {
				tasks = append(tasks, t)
				break
			}
		}
	}
	return tasks
}

// field restricts writes to visible widgets from the requested task and this session's watchers.
func (s *session) field(w widget, task string) *Field {
	if !strings.HasPrefix(w.Scope, "#pywebio-scope-group_") {
		return nil
	}
	for _, child := range w.Contents {
		f := child.Input
		if child.Type != "pin" || f == nil || !strings.HasPrefix(f.Name, task+"_") || s.pins[f.Name] == "" {
			continue
		}
		switch f.Type {
		case "text", "textarea":
			// PyWebIO reads a cleared text widget back as null. Missing pins must remain absent.
			if f.Value == nil {
				f.Value = ""
			}
			f.Options = nil
		case "select", "checkbox":
			if f.Type == "checkbox" {
				f.Value = false
			}
			for _, o := range f.Options {
				if o.Selected {
					f.Value = o.Value
					break
				}
			}
			if f.Type == "select" && len(f.Options) < 2 {
				f.Disabled = true
			}
		default:
			continue
		}
		return f
	}
	return nil
}

// page collects one task. PyWebIO ends each group with a navigation button but has no end-of-form event.
func (s *session) page(ctx context.Context, task string, access TaskAccess) (Page, error) {
	p := Page{Config: s.name, Tasks: s.available(access), Status: s.state}
	if !access.Admin && (len(p.Tasks) == 0 || slices.Contains(access.Hidden, task)) {
		return p, ErrDenied
	}
	if task == "" && len(p.Tasks) > 0 {
		task = p.Tasks[0].ID
	}
	if !slices.ContainsFunc(p.Tasks, func(t Task) bool { return t.ID == task }) {
		return p, ErrInvalid
	}
	p.Task = task
	if err := s.event(ctx, "callback", s.menu[task], 0); err != nil {
		return p, err
	}
	var quiet <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return p, ctx.Err()
		case <-quiet:
			p.Status = s.state
			if len(p.Fields) == 0 {
				return p, ErrInvalid
			}
			data, err := json.Marshal([]any{s.name, task, p.Fields})
			if err != nil {
				return p, err
			}
			p.Revision = fmt.Sprintf("%x", sha256.Sum256(data))
			return p, nil
		case f, ok := <-s.frames:
			if !ok {
				return p, s.readErr
			}
			if e := s.accept(ctx, f, ""); e != nil {
				return p, e
			}
			if f.Command != "output" {
				continue
			}
			if x := s.field(f.Spec, task); x != nil {
				quiet = nil
				p.Fields = append(p.Fields, *x)
			}
			if f.Spec.Scope == "#pywebio-scope-navigator" {
				quiet = time.After(160 * time.Millisecond)
			}
		}
	}
}

// Fields selects a task by its stable native identifier.
func (c Client) Fields(ctx context.Context, name, task string, access TaskAccess) (Page, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	s, e := c.open(ctx, name)
	if e != nil {
		return Page{}, e
	}
	defer s.close()
	return s.page(ctx, task, access)
}

// change converts a single permitted field to its PyWebIO event value.
func (p Page) change(revision, key string, value any) (any, error) {
	if p.Revision != revision || p.Status == "running" {
		return nil, ErrConflict
	}
	for _, f := range p.Fields {
		if f.Name != key || f.Disabled {
			continue
		}
		switch value.(type) {
		case string, bool, float64:
		default:
			return nil, ErrInvalid
		}
		switch f.Type {
		case "checkbox":
			if value == true {
				return []bool{true}, nil
			}
			if value == false {
				return []bool{}, nil
			}
		case "select":
			for _, o := range f.Options {
				if o.Value == value {
					return value, nil
				}
			}
		case "text", "textarea":
			if v := fmt.Sprint(value); len(v) <= 8192 {
				return v, nil
			}
		}
	}
	return nil, ErrInvalid
}

// Edit sends exactly one pin callback and verifies the persisted value through a new session.
func (c Client) Edit(ctx context.Context, name, task string, access TaskAccess, revision, key string, value any, allowed func() bool) (Page, error) {
	release, ok := c.beginChange(name)
	if !ok {
		return Page{}, ErrConflict
	}
	defer release()
	ctx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	s, e := c.open(ctx, name)
	if e != nil {
		return Page{}, e
	}
	defer s.close()
	p, e := s.page(ctx, task, access)
	if e != nil {
		return Page{}, e
	}
	data, e := p.change(revision, key, value)
	if e != nil {
		return Page{}, e
	}
	if allowed != nil && !allowed() {
		return Page{}, ErrDenied
	}
	if e = s.event(ctx, "callback", s.pins[key], data); e != nil {
		return Page{}, e
	}
	for {
		f, err := s.next(ctx, "")
		if err != nil {
			return Page{}, err
		}
		if f.Command == "toast" && strings.HasPrefix(f.Task, "_alas_thread_update_config-") {
			break
		}
	}
	p, e = c.Fields(ctx, name, task, access)
	if e != nil {
		return Page{}, e
	}
	if got := p.Value(key); got == nil || fmt.Sprint(got) != fmt.Sprint(value) {
		return Page{}, ErrConflict
	}
	return p, nil
}
