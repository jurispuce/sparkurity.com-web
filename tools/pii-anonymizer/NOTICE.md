# Third-party components

The built file `static/tools/pii-anonymizer/app/index.html` bundles the following packages. Exact versions are pinned in `package.json`; each package's full licence text is in its npm package.

| Component | Version | Licence | Used for |
|---|---|---|---|
| [MuPDF.js](https://www.npmjs.com/package/mupdf) (Artifex Software) | 1.28.6 | AGPL-3.0-or-later | PDF text extraction, redaction and preview |
| [ONNX Runtime Web](https://www.npmjs.com/package/onnxruntime-web) (Microsoft) | 1.31.0-dev.20260914 | MIT | Running the detection model |
| [Tokenizers.js](https://www.npmjs.com/package/@huggingface/tokenizers) (Hugging Face) | 0.2.0 | Apache-2.0 | Tokenising text for the model |
| [JSZip](https://www.npmjs.com/package/jszip) | 3.10.2 | MIT (dual MIT / GPL-3.0-or-later) | Reading and writing docx and xlsx |
| [docx-preview](https://www.npmjs.com/package/docx-preview) | 0.4.1 | Apache-2.0 | Rendering docx previews |

No detection model is bundled.
