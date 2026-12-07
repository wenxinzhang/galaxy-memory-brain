# 第三方资源与归属声明

本项目代码采用 MIT。以下资源遵循各自许可证：

### Human cortical surface and derived surface filaments

- Original author: **Anderson Winkler**
- Original work: [Brain for Blender](https://brainder.org/research/brain-for-blender/)
- Source archive: https://s3.us-east-2.amazonaws.com/brainder/software/brain4blender/smallfiles/pial_Full_obj.tar.bz2
- License: [Creative Commons Attribution-ShareAlike 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/)

Changes: converted Wavefront OBJ meshes to indexed binary positions and faces,
centered coordinates and uniformly scaled them to 3.65 units; generated
decorative surface-following filaments from mesh edges; generated smoothed
hologram strands from mesh adjacency; applied artistic display transforms,
shaders, and colors. Memory placement and decorative strands are artistic,
not anatomical or scientific connections. No endorsement by the original
author is implied.

This notice applies to `web/assets/cortex/lh.bin`, `rh.bin`,
`lh.fibers.bin`, `rh.fibers.bin`, `lh.hologram.bin`, `rh.hologram.bin`,
and derived cortical geometry, plus their metadata files. The full notice
ships in the package as `web/assets/cortex/LICENSE-ATTRIBUTION.md`,
`web/assets/cortex/metadata.json`, `web/assets/cortex/hologram-metadata.json`,
and `web/assets/CORTEX-LICENSE-ATTRIBUTION.md`.

### Three.js

`web/assets/three/` is a subset of [three.js](https://threejs.org/),
distributed under the MIT license. The upstream license text is kept with
the vendored files.

### Other bundled files

`web/assets/DAFEIYU-LICENSE.txt` carries the project-level MIT notice for
the visualization app.

This package bundles the following third-party assets under `web/assets/`.
They are NOT covered by the MIT license above.

## GoogleCloudPlatform/knowledge-compiler（思路参考，未复制代码）

- 来源：https://github.com/GoogleCloudPlatform/knowledge-compiler （Apache License 2.0）
- 参考内容：资料摄取的格式处理思路（Office 走 ZIP+XML、PDF 走外部工具、SHA-256 缓存）、内容校验项（断链、孤立、漂移、过期）、
  勘误「三态」思路、词法查重、根索引与变更日志。实现均为本项目用 Node.js 标准库重写，未复制其源码。
- Open Knowledge Format（OKF）v0.3：https://github.com/open-knowledge-format/open-knowledge-format （Apache License 2.0），
  本项目新写入的卡片带 OKF 必填字段 `type`，信任分级参照其 §5.2–5.3。
