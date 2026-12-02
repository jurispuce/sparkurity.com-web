# Local PII Anonymizer

Finds and replaces personal data (and, optionally, organisation data) in txt, md, csv, docx, xlsx and pdf files. It runs fully in the browser: one self-contained HTML file, no server, and a Content-Security-Policy that blocks every network request.

Live: <https://sparkurity.com/tools/pii-anonymizer/app/> · Blog post: <https://sparkurity.com/blog/local-pii-anonymizer/>

## Build

```bash
cd tools/pii-anonymizer
npm install --ignore-scripts
npm run build
```

This writes `static/tools/pii-anonymizer/app/index.html` (about 11 MB), which Hugo publishes as is. Commit the built file together with the source change that produced it.

## Layout

| Path | What |
|---|---|
| `src/app.js` | All logic: regex rules, Latvian name rules, model inference, file formats, UI |
| `src/index.template.html` | Page shell, styles, Content-Security-Policy |
| `build.mjs` | Bundles the code and embeds the two WebAssembly binaries (gzip + base64) |

Rules you are most likely to edit are at the top of `src/app.js`: `PATTERNS` (regex identifiers), `CUES` and `FIRST_NAMES` (Latvian name rules), `ORG_RE` (which entity types count as organisation data).

## Model

The app does not include a model. Users load a local folder with an ONNX token-classification model (`model.onnx` or `model_quantized.onnx`, `config.json`, `tokenizer.json`, `tokenizer_config.json`). Preparation steps are on the app's start screen. Check the licence of whichever model you use.

## Licence

Copyright (C) 2026 Sparkurity.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed WITHOUT ANY WARRANTY. See `LICENSE`.

AGPL applies because the app embeds MuPDF. This licence covers `tools/pii-anonymizer/` and the built file only, not the rest of this repository. Third-party components are listed in `NOTICE.md`.
