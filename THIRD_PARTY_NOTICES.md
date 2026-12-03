# Third-party notices

This package redistributes the following third-party artifacts inside the
repository so that the plugin works fully offline with no external services.

## bge-small-zh-v1.5 (ONNX, int8)

- Upstream model: <https://huggingface.co/BAAI/bge-small-zh-v1.5>
- ONNX conversion: <https://huggingface.co/Xenova/bge-small-zh-v1.5>
- Files: `models/model_int8.onnx` (23.9 MB), `models/vocab.txt`,
  `models/tokenizer.json`, `models/config.json`
- License: MIT (see the model card)
- Citation:
  > Shitao Xiao, Zheng Liu, Peitian Zhang, Niklas Muennighoff.
  > C-Pack: Packaged Resources To Advance General Chinese Embedding. 2023.

## ONNX Runtime Web

- Upstream: <https://github.com/microsoft/onnxruntime>
- **Not redistributed**: installed as the npm dependency `onnxruntime-web@1.31.1`
  and copied into the user's data directory at first run. Repository contains no binary.
- License: MIT

## Runtime dependency licenses

- `zod` — MIT
- `@deepseek-ai/schemastery` — MIT

## Notes

- The plugin sends the text of conversation turns to the bundled embedding
  model only; no network request is made for embeddings.
- Consolidation calls the model provider already configured in your DSH
  profile (`ctx.llm`); this package does not ship or store any API key.
