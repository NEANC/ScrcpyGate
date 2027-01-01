# Mirror console and linked view

[Workbench controls](guide.md#workbench-controls) · [简体中文](multiview.zh.md)

Select a device in the sidebar to open its stream. The top bar shows the current device, control status and stream details. Use the toolbar below the picture to watch or take control. On a narrow screen, swipe across the status bar to see more.

## Stream diagnostics and playback

Select the live figures next to **Quality**, or the readout above the fullscreen toolbar, to open **Stream diagnostics**. The panel samples gateway, received, decoded and presented frames per second. Canvas reports frames drawn. A still screen may produce no frames. A dash means no sample is available. The largest gateway gap and the corresponding source timestamp gap describe the same pair of frames.

Compare the encoder target and actual rate with the combined viewer egress and this browser's receive rate. WebRTC also reports jitter, loss and retransmission requests when available. Auto uses these signals and playback backlog to detect congestion. For sampled inputs, the gateway acknowledges a successful control write. The next frame displayed after that acknowledgement can be unrelated to the input. See [stream diagnostics](configuration.md#reading-stream-diagnostics) for the measurement boundaries.

WebRTC uses native playback by default. Enable **Try WebCodecs for WebRTC** in **Display settings** for the next single-device connection. Direct decoding requires a secure context and access to encoded frames. When direct decoding fails, the viewer tries native playback. If WebRTC fails, it returns to WebSocket. The status bar shows the player and known fallback reasons.

## Arrange the workspace

- **Sidebar:** Drag the six-dot handle on a device or ALAS instance, or focus the handle and press ↑ or ↓. The lists are ordered separately. Drag the sidebar edge on desktop to change its width; double-click to reset it. These preferences stay in this browser for your account.
- Open **Console** as an administrator to see enabled devices. Choose **Preview** on a window or **Start all previews** for up to 12 simultaneous streams. Choose **Open** to return to a single device.
- Enable **Auto fit** to choose the best fit, a fixed column count or a featured device above the other windows. Select **Move** and drag a window onto another, or select two windows in turn to swap them. Drag the zoom slider to return to manual sizing.

## Use ALAS alongside the streams

The workbench's [profile editor](guide.md#profile-settings-and-native-webui) shows the native ALAS fields you can access. It does not load the full WebUI or use an iframe. You can edit permitted fields when the task is stopped. Only administrators can open the full site under **ALAS management → Native WebUI**.

1. With ALAS enabled, select **Linked view** beside **ALAS instances**. Select an instance to show its profile or switch profiles without restarting previews.
2. Standard users can view one device and only the profiles assigned to them for that device. Administrators can select up to 16 devices in the sidebar. Selecting an offline device reserves a window and requests a preview when it reconnects. Select it again or use **Stop all** to cancel the pending preview.
3. Drag the divider or use its arrow keys to resize the panes. Move it all the way right on desktop or down on a phone to hide ALAS without discarding edits. Drag it back to reopen the editor or double-click the divider to restore automatic sizing.

If you are already watching a single stream, **Linked view** keeps the stream and its bottom toolbar. Adding a second device switches both to previews. Request control again in the preview windows.

## Control one or several devices

**Linked view** changes the layout. It does not synchronize input. In either multi-device view, select **Control mode**, then **Control** below each running preview you want to operate. Wait for each request to succeed. By default, input affects only the window you use. A device under someone else's control stays view-only.

With two controlled windows, select **Sync control** to link them. With three or more, select at least two devices and confirm. Use **Choose devices to sync** beside the sync button to change the group. Newly controlled devices stay independent until selected. Touches, scrolling, keys and pasted text are shared within the group from any member. Touches and scrolling use relative positions. ALAS edits stay separate.

Open **Send text** in the toolbar or the More menu. Check the listed devices before sending the same text to each. **Save snippet** stores text in this browser under your account. Select a snippet to fill the input or use its delete button to remove it. **Keep sensitive text out of saved snippets and disable sync before entering it.**

Select the sync button again to work independently. Removing a window releases control of that device only. Sync turns off automatically when fewer than two group members remain under control. Use **Release all** to release all windows.

## On a phone

In Console and Linked view, tap **Layout** in the preview toolbar to change orientation, preview rate, automatic arrangement, featured device, device headers or zoom. Tap **Move**, select two previews to swap them, then tap the check mark to finish. Tap outside the panel to dismiss it.

On narrow screens, **Linked view** stacks the panes. In **Console** (the four-square icon), tap the sliders for **Display settings** or the pointer for **Control mode**. Swipe inside a controlled picture to operate the device, or start a swipe on its name to scroll the workspace.
