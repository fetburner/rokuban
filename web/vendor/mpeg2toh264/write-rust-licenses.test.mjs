import { describe, expect, it } from 'vitest'
import { parseCargoTree } from './write-rust-licenses.mjs'

describe('parseCargoTree', () => {
  it('selects the external crates from real cargo tree output and skips the workspace crates', () => {
    const tree = [
      'mpeg2toh264-wasm v0.1.0 (/src/crates/mpeg2toh264-wasm)',
      'js-sys v0.3.103',
      'cfg-if v1.0.4',
      'futures-util v0.3.33',
      'futures-core v0.3.33',
      'futures-task v0.3.33',
      'pin-project-lite v0.2.17',
      'slab v0.4.12',
      'wasm-bindgen v0.2.126',
      'cfg-if v1.0.4',
      'once_cell v1.21.4',
      'wasm-bindgen-shared v0.2.126',
      'unicode-ident v1.0.24',
      'mpeg2toh264 v0.1.0 (/src/crates/mpeg2toh264)',
      'wasm-bindgen v0.2.126 (*)',
    ].join('\n')
    expect([...parseCargoTree(tree)].sort()).toEqual([
      'cfg-if@1.0.4',
      'futures-core@0.3.33',
      'futures-task@0.3.33',
      'futures-util@0.3.33',
      'js-sys@0.3.103',
      'mpeg2toh264-wasm@0.1.0',
      'mpeg2toh264@0.1.0',
      'once_cell@1.21.4',
      'pin-project-lite@0.2.17',
      'slab@0.4.12',
      'unicode-ident@1.0.24',
      'wasm-bindgen-shared@0.2.126',
      'wasm-bindgen@0.2.126',
    ])
  })

  it('throws on a git dependency instead of dropping it', () => {
    expect(() => parseCargoTree('evil v1.0.0 (https://github.com/x/evil#abc123)')).toThrow(
      'Unexpected cargo tree line: evil v1.0.0 (https://github.com/x/evil#abc123)',
    )
  })

  it('throws on a path crate outside the workspace instead of dropping it', () => {
    expect(() => parseCargoTree('yadif v0.1.0 (/src/packages/yadif)')).toThrow(
      'Unexpected cargo tree line: yadif v0.1.0 (/src/packages/yadif)',
    )
  })
})
