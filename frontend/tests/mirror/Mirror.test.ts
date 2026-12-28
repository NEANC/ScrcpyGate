import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const state=vi.hoisted(()=>({rows:[] as Record<string,unknown>[],controls:[] as Array<()=>unknown>,stats:[] as Array<(value:Record<string,unknown>)=>void>,created:[] as Array<{destroy:ReturnType<typeof vi.fn>;release:ReturnType<typeof vi.fn>;owned:boolean}>}))
vi.mock('../../src/api',()=>({request:vi.fn(async()=>({items:state.rows}))}))
vi.mock('../../src/media',()=>({
  setTargets:vi.fn((targets:()=>unknown[])=>state.controls.push(targets)),
  createViewer:vi.fn((_video:HTMLVideoElement,options:{deviceId:string;onControl:(owned:boolean)=>void;onStats?:(value:Record<string,unknown>)=>void})=>{
    if(options.onStats)state.stats.push(options.onStats)
    const value={owned:options.deviceId!=='b',destroy:vi.fn(),release:vi.fn(),start:vi.fn(async()=>{}),stop:vi.fn(async()=>{}),acquire:vi.fn(async()=>true),setRotation:vi.fn(),key:vi.fn(),text:vi.fn(),send:vi.fn(()=>true),protocol:'ws'}
    state.created.push(value)
    options.onControl(value.owned)
    return value
  }),
}))
import Mirror from '../../src/mirror/Mirror.vue'

describe('mirror workbench',()=>{
  beforeEach(()=>{state.rows=[{id:'a',name:'Pixel',online:true},{id:'b',name:'Tablet',online:true,can_control:false}];state.controls=[];state.stats=[];state.created=[];localStorage.clear();history.replaceState(null,'','/mirror')})

  it('shows transport diagnostics reported by the media viewer',async()=>{
    const wrapper=mount(Mirror)
    await flushPromises()
    state.stats[0]?.({protocol:'webrtc',width:800,height:600,kbps:1200,fps:18,rttMs:24})
    await flushPromises()
    expect(wrapper.text()).toContain('webrtc')
    expect(wrapper.text()).toContain('1200 kbps')
    expect(wrapper.text()).toContain('RTT 24 ms')
    wrapper.unmount()
  })

  it('selects a deep-linked device and switches between single, split, and grid',async()=>{
    history.replaceState(null,'','/mirror?device=b')
    const wrapper=mount(Mirror)
    await flushPromises()
    expect(wrapper.text()).toContain('Tablet')
    expect(wrapper.find('button[aria-pressed="true"]').exists()).toBe(true)
    await wrapper.findAll('button').find(b=>b.text().includes('分屏'))!.trigger('click')
    expect(wrapper.findAll('button').find(b=>b.text().includes('分屏'))!.attributes('aria-pressed')).toBe('true')
    await wrapper.findAll('button').find(b=>b.text().includes('总控台'))!.trigger('click')
    expect(wrapper.findAll('button').find(b=>b.text().includes('总控台'))!.attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })

  it('starts only selected grid tiles and synchronizes authorized owners',async()=>{
    localStorage.setItem('scrcpygate-view-mode','grid')
    const wrapper=mount(Mirror)
    await flushPromises()
    const add=wrapper.findAll('button').filter(b=>b.text().includes('加入总控台'))
    await add[0].trigger('click'); await add[1].trigger('click'); await flushPromises()
    const sync=wrapper.findAll('label').find(label=>label.text().includes('同步控制'))!.find('input')
    expect((sync.element as HTMLInputElement).disabled).toBe(false)
    await sync.setValue(true)
    expect(state.controls.at(-1)?.()).toHaveLength(1)
    expect(wrapper.text()).toContain('仅观看')
    wrapper.unmount()
  })

  it('destroys each tile and viewer when permissions remove its device',async()=>{
    localStorage.setItem('scrcpygate-view-mode','grid')
    const wrapper=mount(Mirror)
    await flushPromises()
    await wrapper.findAll('button').find(b=>b.text().includes('加入总控台'))!.trigger('click')
    await flushPromises()
    state.rows=[]
    await wrapper.find('button[aria-label="刷新设备"]').trigger('click')
    await flushPromises()
    expect(state.created[0].release).toHaveBeenCalledOnce()
    expect(state.created[0].destroy).toHaveBeenCalledOnce()
    wrapper.unmount()
  })
})
