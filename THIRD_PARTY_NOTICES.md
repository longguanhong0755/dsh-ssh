# Third-party notices

`@looooong/dsh-ssh` is MIT-licensed; see [LICENSE](LICENSE).

The packages below are the only third-party software this plugin depends on.
`@xterm/xterm` and `@xterm/addon-fit` are **vendored into the browser bundle**
(`lib/client.js`): `npm run build:client` inlines their UMD builds and the
`@xterm/xterm` stylesheet, so their notices travel with the generated file.
`@xterm/headless` and `@xterm/addon-serialize` are Node.js dependencies used by
the host side and are not bundled.

| Package | Version | Where it is used |
| --- | --- | --- |
| `@xterm/xterm` | 5.5.0 | vendored into `lib/client.js` (`lib/xterm.js`, `css/xterm.css`) |
| `@xterm/addon-fit` | 0.10.0 | vendored into `lib/client.js` (`lib/addon-fit.js`) |
| `@xterm/headless` | 5.5.0 | Node.js dependency (terminal state on the host) |
| `@xterm/addon-serialize` | 0.13.0 | Node.js dependency (terminal serialization) |

All four are MIT-licensed and are published by the xterm.js project
(https://github.com/xtermjs/xterm.js). The full MIT license text follows each
package's copyright notice.

---

## xterm.js (`@xterm/xterm` 5.5.0)

Vendored files: `lib/xterm.js` (UMD build inlined into `lib/client.js`) and
`css/xterm.css` (inlined into `lib/client.js`).

```text
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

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
```

---

## `@xterm/addon-fit` 0.10.0

Vendored file: `lib/addon-fit.js` (UMD build inlined into `lib/client.js`).

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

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
```

---

## `@xterm/headless` 5.5.0

Node.js dependency; not vendored into `lib/client.js`. The npm package ships no
separate LICENSE file but declares `"license": "MIT"` in its `package.json` and
is part of the xterm.js project; the MIT terms above apply with the copyright
held by The xterm.js authors:

```text
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
```

---

## `@xterm/addon-serialize` 0.13.0

Node.js dependency; not vendored into `lib/client.js`. The npm package ships no
separate LICENSE file; its source headers declare `@license MIT`:

```text
Copyright (c) 2019, The xterm.js authors. All rights reserved.
```

The MIT license text in the `@xterm/addon-fit` section above applies.