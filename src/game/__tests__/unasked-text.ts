/**
 * The text of every shader this renderer builds for a game that asks for nothing new, hashed, and the text of the
 * declarations that lay out what those builds read, hashed too: what `sway-unasked.test.ts` holds to the figures
 * `sway-unasked-golden.json` took from v0.49.0. It is a node-side stand-in for the pixel goldens (`unasked.gpu.test.ts`
 * and the rest), which need a GPU: a build whose text is the same to the byte, over the same layouts, is compiled to the
 * same program, so what this holds cannot have moved a pixel. It is not a replacement for them, and says so.
 *
 * Nothing here may name a thing added after v0.49.0: the golden is written by running this very file against an
 * archive of that tag, and a name that is not there would stop it.
 */

import * as grassPass from '../grass-pass';
import rendererSource from '../renderer.ts?raw';
import * as shaders from '../shaders';

/**
 * Sixty-four bits of two FNV-1a runs from different seeds, as sixteen hex digits: a pin for a text to be held to, not a
 * defence against anyone (there is no node types package here to take a real hash from, and none is worth adding).
 */
function sha(text: string): string {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** The renderer's layouts: the vertex buffers' (by name) and the bind groups' that the builds are made over, as written. */
const LAYOUT_NAMES = ['INSTANCE_LAYOUT', 'MATERIAL_LAYOUT', 'PATTERN_LAYOUT', 'TEXTURE_LAYOUT', 'PAINT_LAYOUT', 'UV_LAYOUT', 'CARD_LAYOUT'];

/** Each figure is keyed by what it hashes; a key is never reused for something else. */
export function unaskedDigest(): Record<string, string> {
  const out: Record<string, string> = {};

  // every string the shader module and the grass pass export: the depth passes, the post chain, the grass's growth
  for (const [name, value] of Object.entries(shaders)) if (typeof value === 'string') out[`shaders.${name}`] = sha(value);
  for (const [name, value] of Object.entries(grassPass)) if (typeof value === 'string') out[`grass-pass.${name}`] = sha(value);

  // every build of the scene shader a group can be drawn through, and the mirror's, over every setting of the ladder
  const bit = (n: number, i: number) => (n >> i & 1) === 1;
  for (let n = 0; n < 32; n++) {
    const base = { cullLights: bit(n, 0), points: bit(n, 1), shadows: bit(n, 2), patterned: bit(n, 3), toon: bit(n, 4) };
    const tag = `c${+base.cullLights}p${+base.points}s${+base.shadows}a${+base.patterned}t${+base.toon}`;
    const kinds: Record<string, shaders.SceneVariant | null> = {
      plain: {},
      flowing: { flowing: true },
      textured: { textured: true },
      carded: { carded: true },
      'carded-coverage': { carded: true, coverage: true },
      // the painted build is toon only, and throws for any other look
      painted: base.toon ? { painted: true } : null,
    };
    for (const [kind, extra] of Object.entries(kinds)) {
      if (!extra) continue;
      for (const mirrored of [false, true]) {
        out[`scene.${kind}${mirrored ? '.mirrored' : ''}.${tag}`] = sha(shaders.sceneSource({ ...base, ...extra, mirrored }));
      }
    }
    // the grass's own builds are the scene's fragment stage behind its vertex stage, matte or not
    for (const matte of [false, true]) out[`scene.grass${matte ? '.matte' : ''}.${tag}`] = sha(shaders.sceneWith(grassPass.GRASS_VERTEX, { ...base, matte }));
  }
  for (const shadows of [false, true]) out[`clear.${shadows}`] = sha(shaders.clearSource(shadows));

  // the declarations the builds are laid out over, as the renderer's source has them
  const source = rendererSource;
  for (const name of LAYOUT_NAMES) {
    const found = new RegExp(`const ${name}: GPUVertexBufferLayout = \\{[\\s\\S]*?\\n\\};`).exec(source);
    out[`layout.${name}`] = found ? sha(found[0]) : 'missing';
  }
  for (const [name, start] of [['sceneLayout', 'this.sceneLayout = device.createBindGroupLayout({'], ['depthLayout', 'this.depthLayout = device.createBindGroupLayout({'], ['cutLayout', 'this.cutLayout = device.createBindGroupLayout({']] as const) {
    const at = source.indexOf(start);
    const end = at < 0 ? -1 : source.indexOf('\n    });', at);
    out[`layout.${name}`] = at < 0 || end < 0 ? 'missing' : sha(source.slice(at, end));
  }
  return out;
}
