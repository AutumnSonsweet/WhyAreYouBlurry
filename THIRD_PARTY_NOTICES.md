# Third-party notices

The code of this project is under the MIT license in `LICENSE`. The files below are not,
and keep their own terms.

## Eraser (subject selection, comes with the page)

- Files: `public/models/eraser/model_fp16.onnx`, `public/models/eraser/model_int8.onnx`,
  unchanged from <https://huggingface.co/JvasquezT/eraser> at revision
  `c6b517a9649ba557f7ac83c22d3fbf36e47a68f5` (`onnx/` folder).
- License: Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0),
  <https://creativecommons.org/licenses/by-nc/4.0/>. Non-commercial use only.
  选择主体用的 Eraser 模型以 CC BY-NC 4.0 许可发布，只能用于非商业用途。
- Attribution: Eraser by JvasquezT, distilled from BiRefNet. The data and models behind it are
  listed in `public/models/eraser/NOTICE.md`, copied from the model's repository.

## RMBG-1.4 (subject selection, downloaded only when asked for)

- Not part of this repository or of the built page. When a person chooses it under
  "选择主体 → 高级设置", the page downloads `onnx/model_fp16.onnx` (with WebGPU) or
  `onnx/model_quantized.onnx` (without) from <https://huggingface.co/briaai/RMBG-1.4> at
  revision `da1d078376e6691105a5530a374a010627fc60b5` and keeps it in the browser's cache.
- License: BRIA RMBG-1.4 license, source-available for non-commercial use,
  <https://bria.ai/bria-huggingface-model-license-agreement/>.

## ONNX Runtime Web

- `onnxruntime-web` 1.31.1, bundled into the built page to run the models.
- License: MIT, Copyright (c) Microsoft Corporation. <https://github.com/microsoft/onnxruntime>
- Its WebAssembly files include code from other projects, under the terms listed in ONNX
  Runtime's own notices:
  <https://github.com/microsoft/onnxruntime/blob/v1.31.1/ThirdPartyNotices.txt>

## Sample picture

- `public/sample/group.jpg`: "The official portrait of the Expedition 73 crew"
  (iss073-s-002), NASA Johnson Space Center / Josh Valcarcel, public domain.
  <https://commons.wikimedia.org/wiki/File:The_official_portrait_of_the_Expedition_73_crew_(iss073-s-002).jpg>
  Scaled to 1600 × 1280 and saved as JPEG.
