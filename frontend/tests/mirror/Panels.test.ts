import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const state=vi.hoisted(()=>({calls:[] as Array<{path:string;options?:Record<string,unknown>}>}))
vi.mock('../../src/api',()=>({ApiError:class extends Error{},request:vi.fn(async(path:string,options?:Record<string,unknown>)=>{
  state.calls.push({path,options})
  if(path==='/api/video/preferences')return {preset_catalog:[{id:'balanced',name:'Balanced',max_size:1280,max_fps:30,video_bit_rate:3000000}],enabled_presets:['balanced'],selected_preset_id:'balanced',stream_mode:'raw',enabled_stream_modes:['raw','legacy']}
  if(path==='/api/alas/configs')return {configs:[{config_name:'Farm',can_run:true,can_edit:true,is_default:true}],default_config:'Farm'}
  if(path==='/api/alas/status')return {status:'stopped',can_run:true,can_edit:true}
  if(path==='/api/alas/toggle')return {ok:true,status:'running'}
  return {}
})}))
import QualityPanel from '../../src/mirror/QualityPanel.vue'
import AlasPanel from '../../src/mirror/AlasPanel.vue'

describe('mirror panels',()=>{
  beforeEach(()=>{state.calls=[];vi.stubGlobal('confirm',()=>true)})

  it('loads and saves an allowed video preset and protocol',async()=>{
    const wrapper=mount(QualityPanel)
    await flushPromises()
    expect(wrapper.text()).toContain('Balanced')
    await wrapper.find('select').setValue('legacy')
    await wrapper.findAll('button').find(b=>b.text().includes('保存并应用'))!.trigger('click')
    await flushPromises()
    const save=state.calls.find(call=>call.path==='/api/video/preferences'&&call.options?.method==='PUT')
    expect(save?.options?.body).toEqual({profile:'balanced',stream_mode:'legacy'})
    wrapper.unmount()
  })

  it('loads authorized ALAS controls and submits only an allowed action',async()=>{
    const wrapper=mount(AlasPanel,{props:{deviceId:'device-a'}})
    await flushPromises()
    expect(wrapper.text()).toContain('Farm')
    await wrapper.findAll('button').find(b=>b.text().includes('启动'))!.trigger('click')
    await flushPromises()
    expect(state.calls.some(call=>call.path==='/api/alas/toggle'&&call.options?.method==='POST')).toBe(true)
    wrapper.unmount()
  })
})
