/**
 * A frame held on to, to be laid over another.
 *
 * A canvas keeps what was last drawn in it and will not give it back: the next
 * texture it hands out is blank. So a still frame that something is to be faded
 * in over is drawn in here first and copied to the canvas from here, and is
 * laid over what follows for as long as the fade lasts.
 */
import { shader, type Gpu } from '../gpu/context';

const WGSL = `
@group(0) @binding(0) var held: texture_2d<f32>;
@group(0) @binding(1) var<uniform> weight: vec4f;
@vertex fn vsMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn fsMain(@builtin(position) at: vec4f) -> @location(0) vec4f {
  // pixel for pixel: the one is the size of the other
  return vec4f(textureLoad(held, vec2i(at.xy), 0).rgb, weight.x);
}
`;

export class HeldFrame {
  private texture: GPUTexture | null = null;
  private bind: GPUBindGroup | null = null;
  // assigned when it compiles; nothing is held before `ready`
  private pipeline!: GPURenderPipeline;
  private weight: GPUBuffer;
  /** Whether the pipeline has compiled. */
  compiled = false;

  constructor(private ctx: Gpu) {
    const { device } = ctx;
    this.weight = device.createBuffer({ label: 'held weight', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const module = shader(device, WGSL, 'held frame');
    const over: GPUBlendComponent = { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' };
    device.createRenderPipelineAsync({
      label: 'held frame',
      layout: 'auto',
      vertex: { module, entryPoint: 'vsMain' },
      // the canvas stays opaque whatever is laid on it
      fragment: { module, entryPoint: 'fsMain', targets: [{ format: ctx.format, blend: { color: over, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' } } }] },
      primitive: { topology: 'triangle-list' },
    }).then((p) => { this.pipeline = p; this.compiled = true; }, (err) => { console.error('the held frame could not be compiled:', err); });
  }

  /** The texture to draw the frame to be held into, `width` by `height`. */
  target(width: number, height: number): GPUTextureView {
    if (!this.texture || this.texture.width !== width || this.texture.height !== height) {
      this.texture?.destroy();
      this.texture = this.ctx.device.createTexture({
        label: 'held frame', size: [width, height], format: this.ctx.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.bind = this.ctx.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: this.texture.createView() }, { binding: 1, resource: { buffer: this.weight } }],
      });
    }
    return this.texture.createView();
  }

  /** Lay the held frame over `view`, which it is the size of: all of it at 1, none at 0. `fresh` where there is nothing under it yet. */
  lay(view: GPUTextureView, weight: number, fresh = false) {
    if (!this.bind || weight <= 0) return;
    const { device } = this.ctx;
    device.queue.writeBuffer(this.weight, 0, new Float32Array([weight, 0, 0, 0]));
    const encoder = device.createCommandEncoder({ label: 'held frame' });
    const pass = encoder.beginRenderPass({
      label: 'held frame',
      colorAttachments: [{ view, loadOp: fresh ? 'clear' : 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bind);
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  dispose() { this.texture?.destroy(); this.weight.destroy(); }
}
