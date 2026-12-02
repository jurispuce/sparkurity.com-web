---
title: A PII anonymizer that never sends your documents anywhere
kicker: Free tool
date: 2026-12-02
description: A free, open-source tool that finds and replaces personal data in Word, Excel, PDF and text files. It runs entirely in your browser, works offline and handles Latvian.
intro: Before a contract, audit plan or incident report goes to a colleague, a supplier or an AI assistant, the names and personal codes in it usually should not. This tool removes them on your own computer, with no upload and no account.
tool:
  open_label: Open the anonymizer
  open_url: /tools/pii-anonymizer/app/
  open_event: tool-open
  download_label: Download for offline use
  download_url: /tools/pii-anonymizer/app/index.html
  download_name: sparkurity-pii-anonymizer.html
  download_event: tool-download
  note: One HTML file, about 11 MB. Works in current Chrome, Edge, Firefox and Safari. Free software under AGPL-3.0.
---

## Why we built it

Most anonymization services ask you to upload the very documents you are trying to protect. For audit evidence, contracts and HR files that is often not acceptable, and for many of our clients it is not allowed.

So we built a tool that works the other way round. The whole application is a single web page. It carries its own PDF engine and its own model runtime, and the page itself forbids network access. You can open it from our site or save it and run it on a computer that is not connected to anything.

## What it does

- **Reads** txt, md, csv, docx, xlsx and pdf files.
- **Finds** names, personal codes, addresses, phone numbers, e-mail addresses, IBANs and similar data. You choose whether company names, registration numbers and VAT numbers are included.
- **Shows** the original and the result side by side, with every finding listed. Untick anything that should stay, add terms it missed, and the result updates at once.
- **Replaces** each item with a placeholder such as `<PERSON_NAME_1>`. The same person or company gets the same number in every file you load, so the text stays readable. PDFs get black boxes, and the text underneath is removed, not just covered.
- **Keeps the document intact**: formatting in Word files, formulas and charts in Excel files. Author names, comments and tracked-change authors are cleared.

## How it finds personal data

Three layers work together.

1. **Rules for structured identifiers.** Latvian personal codes, phone numbers, e-mail addresses, IBANs, registration and VAT numbers are matched by pattern. These need no model.
2. **Rules for Latvian names.** A list of common first names in all their case forms (Juris, Jura, Jurim), plus the words that usually introduce a person in a document: *Pārstāvis*, *Kontaktpersona*, *valdes loceklis*, *Sagatavoja* and others. Once a full name is found, every other mention is caught too, including "J. Pūce".
3. **A language model you load yourself.** For names the rules do not know, addresses and free text, the tool runs a token-classification model in the browser. We tested it with [`bardsai/eu-pii-anonimization-multilang`](https://huggingface.co/bardsai/eu-pii-anonimization-multilang), which covers the official EU languages. Any compatible model works; check its licence before you use it.

Without a model the first two layers still run, and the tool tells you clearly that the model is missing.

## Preparing the model

This is a one-time step on a computer with internet access and Python. The resulting folder can be copied to any offline machine.

```bash
python3 -m pip install "optimum[onnxruntime]" huggingface_hub
python3 -c "from huggingface_hub import snapshot_download; snapshot_download('bardsai/eu-pii-anonimization-multilang', local_dir='eu-pii')"
optimum-cli export onnx --model ./eu-pii --task token-classification ./eu-pii-onnx
```

Then open the anonymizer, choose **Load model folder** and select `eu-pii-onnx`. The browser asks for the folder again each time you open the page; nothing is stored between sessions.

## How to check that nothing leaves your computer

You do not have to take our word for it.

- Open your browser's developer tools, switch to the **Network** tab, and process a document. No requests appear.
- View the page source. The first lines contain a Content-Security-Policy with `default-src 'none'`, which makes the browser refuse any connection the page might attempt.
- Disconnect from the network and use it. Everything still works.
- Read the code. It is about a thousand lines and [published in our repository](https://github.com/jurispuce/sparkurity.com-web/tree/main/tools/pii-anonymizer).

## What it does not do

- **It does not guarantee anonymity.** Replacing names gives you pseudonymised text. A job title next to a small employer can still identify a person. Treat the result as a strong first pass and read it before you share it.
- **It misses things.** Unusual names with no introducing word, names written surname-first or in capitals, and anything inside images depend on the model or are not found at all. The findings list is there so that you review it.
- **Scanned PDFs are not processed.** Pages without a text layer are reported and left as they are. Run OCR first.
- **Old formats need converting.** Save .doc and .xls files as .docx and .xlsx first.
- **Large files are slow.** The model runs on one processor thread in the browser.

## Licence and source

The anonymizer is free software under the GNU Affero General Public License, version 3 or later. You may use it, change it and pass it on under the same terms. It comes with no warranty. Source code and the list of third-party components are in [our repository](https://github.com/jurispuce/sparkurity.com-web/tree/main/tools/pii-anonymizer).

If you find personal data it misses in Latvian documents, [tell us](/contact/). The rules are easy to extend.
