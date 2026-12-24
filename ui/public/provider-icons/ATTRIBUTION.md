# Provider icon attribution

52 of the `ProviderIcon-*.svg` files in this directory were copied one-for-one
from `Sources/CodexBar/Resources/ProviderIcon-*.svg` in CodexBar commit
`215efbd39ad58acb4b0cd637c407d63e6183bc8d`:

- Source commit:
  https://github.com/steipete/CodexBar/commit/215efbd39ad58acb4b0cd637c407d63e6183bc8d
- Source directory:
  https://github.com/steipete/CodexBar/tree/215efbd39ad58acb4b0cd637c407d63e6183bc8d/Sources/CodexBar/Resources
- Upstream license:
  https://github.com/steipete/CodexBar/blob/215efbd39ad58acb4b0cd637c407d63e6183bc8d/LICENSE

OpenClaw removes XML declarations, external DTD declarations, and generator
metadata before serving the files as public assets. The SVG geometry and visual
content otherwise match the cited upstream files.

Every bundled provider icon also uses a square view box centered on its mark,
without width or height attributes, so marks share one optical size at any icon
size. Only the view box changes; drawn geometry and colors are untouched.

Provider names and marks remain the property of their respective owners.

## Abliteration icon

`ProviderIcon-abliteration.svg` uses the official favicon mark from
https://abliteration.ai/icon.svg, referenced by https://abliteration.ai/ and
retrieved on October 23, 2026. The background plate is removed, the view box is
cropped to the mark, and fills are normalized to `currentColor`. The three paths
are combined without changing their geometry. The same mark supplies the plugin
activity icon and the opaque white package tile.

The name and mark remain the property of Abliteration AI, Inc.

## Particle icon

`ProviderIcon-particle.svg` uses the official Particle symbol from the inline
SVG wordmark at https://particle.ai/, retrieved on October 29, 2026. The wordmark
paths are removed and the view box is cropped to the 35 × 35 symbol. The symbol
paths retain their original geometry and use `currentColor` for light and dark
themes.

The name and mark remain the property of Particle.

## omp pass icon

`ProviderIcon-stencil.svg` uses the official omp mark from
https://pass.omp.sh/favicon.svg, referenced by https://pass.omp.sh/ and retrieved
on December 21, 2026. The background tile and gradient are removed, the view box
is cropped to the mark, and the fill is normalized to `currentColor`. The path
geometry is unchanged. The same mark supplies the plugin activity icon, and the
package tile keeps the original gradient on opaque white.

The name and mark remain the property of Stencil Labs, Inc.

## Pi icon

`ProviderIcon-pi.svg` is a metadata-cleaned copy of the official Pi logo:

- Source: https://pi.dev/logo.svg
- Press kit: https://pi.dev/press-kit

## LM Studio icon

`ProviderIcon-lmstudio.svg` is the official monochrome outline icon published
by LM Studio:

- Source:
  https://lmstudio.ai/assets/marketing/brand/download/logos/lm-studio-icon-outline-white.svg
- Brand guidelines:
  https://lmstudio.ai/brand

## LongCat icon

`ProviderIcon-longcat.svg` is a metadata-cleaned copy of the official LongCat
brand mark used across the LongCat API Platform (favicon and docs branding),
contributed by the LongCat team at Meituan with permission to use it here:

- Source: https://s3plus.meituan.net/aigc-media-resources/longcat/yeqian-logo.svg
  (the favicon of https://longcat.chat/platform/docs/)
- The white background plate was removed and the inner glyph recolored to
  `currentColor` so the mark renders on both light and dark themes; the
  geometry otherwise matches the cited source.

## Requesty icon

`ProviderIcon-requesty.svg` is the official Requesty brand mark, contributed by
the Requesty team with permission to use it here:

- Source: official Requesty logo vector (https://requesty.ai)
- The wordmark was removed and the mark recolored to `currentColor` so it
  renders on both light and dark themes; the geometry otherwise matches the
  supplied source.

## Nodecode icon

`ProviderIcon-nodecode.svg` is the official Nodecode mark, contributed by
Foresight Labs, the company behind Nodecode, with permission to use it here:

- Source: https://nodecode.ai/icon.svg, referenced by https://nodecode.ai/ and
  retrieved on November 26, 2026.
- The black background plate was removed and the pixel axolotl's colored
  pixels were merged into one `currentColor` shape, with the eyes and mouth left
  open, so the mark renders on both light and dark themes; the pixel geometry
  otherwise matches the cited source. The same shape supplies the plugin
  activity icon and, in brand orange (`#f2570f`), the opaque white package tile.

The name and mark remain the property of Foresight Labs.

## llama.cpp icon

`ProviderIcon-llamacpp.svg` is a metadata-cleaned copy of
`media/llama1-icon-transparent.svg` from the official llama.cpp repository at
commit `2cfef4d117d67ab1dec002915b48a15d11ee1973`:

- Source:
  https://github.com/ggml-org/llama.cpp/blob/2cfef4d117d67ab1dec002915b48a15d11ee1973/media/llama1-icon-transparent.svg
- Upstream license:
  https://github.com/ggml-org/llama.cpp/blob/master/LICENSE

MIT License

Copyright (c) 2023-2026 The ggml authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Lobe Icons

The following files are metadata-cleaned copies (XML declarations and `<title>`
elements removed; geometry unchanged) of the monochrome SVGs published in
`@lobehub/icons-static-svg` version 1.94.0 (MIT):

- Package: https://www.npmjs.com/package/@lobehub/icons-static-svg
- Source repository: https://github.com/lobehub/lobe-icons
- Upstream license: https://github.com/lobehub/lobe-icons/blob/master/LICENSE

| File                           | Upstream icon                                              |
| ------------------------------ | ---------------------------------------------------------- |
| `ProviderIcon-arcee.svg`       | `arcee.svg`                                                |
| `ProviderIcon-baseten.svg`     | `baseten.svg`                                              |
| `ProviderIcon-byteplus.svg`    | `bytedance.svg` (BytePlus is ByteDance's enterprise brand) |
| `ProviderIcon-cerebras.svg`    | `cerebras.svg`                                             |
| `ProviderIcon-cloudflare.svg`  | `cloudflare.svg`                                           |
| `ProviderIcon-cohere.svg`      | `cohere.svg`                                               |
| `ProviderIcon-comfy.svg`       | `comfyui.svg`                                              |
| `ProviderIcon-deepinfra.svg`   | `deepinfra.svg`                                            |
| `ProviderIcon-fal.svg`         | `fal.svg`                                                  |
| `ProviderIcon-featherless.svg` | `featherless.svg`                                          |
| `ProviderIcon-fireworks.svg`   | `fireworks.svg`                                            |
| `ProviderIcon-huggingface.svg` | `huggingface.svg`                                          |
| `ProviderIcon-meta.svg`        | `meta.svg`                                                 |
| `ProviderIcon-microsoft.svg`   | `microsoft.svg`                                            |
| `ProviderIcon-novita.svg`      | `novita.svg`                                               |
| `ProviderIcon-nvidia.svg`      | `nvidia.svg`                                               |
| `ProviderIcon-pixverse.svg`    | `pixverse.svg`                                             |
| `ProviderIcon-qianfan.svg`     | `baiducloud.svg` (Qianfan is Baidu Cloud's model platform) |
| `ProviderIcon-runway.svg`      | `runway.svg`                                               |
| `ProviderIcon-tencent.svg`     | `tencent.svg`                                              |
| `ProviderIcon-together.svg`    | `together.svg`                                             |
| `ProviderIcon-vercel.svg`      | `vercel.svg`                                               |
| `ProviderIcon-vllm.svg`        | `vllm.svg`                                                 |
| `ProviderIcon-volcengine.svg`  | `volcengine.svg`                                           |

MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## CodexBar license

MIT License

Copyright (c) 2026 Peter Steinberger

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## llmman icon

`ProviderIcon-llmman.svg` embeds the llmman manatee mark
(https://github.com/llmmanorg/llmman/releases/download/docs-assets/llmman-mark.png,
SHA-256 `c6036711a349dc8f8b2b4405be90b342b477dbcf4a7d95eb7d05b42702a241d5`,
Apache-2.0), resized to 196 px wide and palette-quantized, in a square view box.
It keeps its colors (see `ui/src/styles/components.css`). The name and mark
remain the property of the llmman project.
