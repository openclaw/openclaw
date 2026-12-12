# Third-party notices

## OpenAI Codex app-server protocol

OpenClaw adapts schemas exported by the [Codex v0.172.0 app-server protocol](https://github.com/openai/codex/tree/rust-v0.172.0/codex-rs/app-server-protocol).
In `src/app-server/protocol-generated/json/`, OpenClaw compacts eight schema
roots, collects their definitions in `v2/CodexAppServerProtocolDefinitions.json`,
and rewrites references to that shared file. The plugin generates its protocol
validators from these schemas.

The protocol material is licensed under the Apache License, Version 2.0. The
[full license included with this package](licenses/openai-codex-LICENSE.txt) is
copied from the [upstream LICENSE](https://github.com/openai/codex/blob/rust-v0.172.0/LICENSE).
The attribution from the [upstream NOTICE](https://github.com/openai/codex/blob/rust-v0.172.0/NOTICE)
that pertains to the protocol is:

```text
OpenAI Codex
Copyright 2025 OpenAI
```

## TypeBox

The standalone validator in `src/app-server/protocol-validators.generated.js` includes code from
[TypeBox](https://github.com/sinclairzx81/typebox/tree/1.4.3). Its [license](https://github.com/sinclairzx81/typebox/blob/1.4.3/license) follows.

TypeBox

The MIT License (MIT)

Copyright (c) 2017-2026 Haydn Paterson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## Acorn

The bundled Acorn parser retains its [upstream MIT license](https://github.com/acornjs/acorn/blob/0e0ece7cc7202624d4aca531be4b515b0114b5d0/acorn/LICENSE)
at `node_modules/acorn/LICENSE`.
