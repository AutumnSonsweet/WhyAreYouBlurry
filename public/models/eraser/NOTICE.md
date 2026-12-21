# Notice: data and models behind this checkpoint

This model was trained by **knowledge distillation**. No human-made masks were used: the training targets are
alpha masks predicted by a larger teacher model on the images below.

| Source                                                                                                 | Used for                                 | License / terms                                                  |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ---------------------------------------------------------------- |
| [BiRefNet](https://huggingface.co/ZhengPeng7/BiRefNet) (`ZhengPeng7/BiRefNet`)                         | Teacher: produced every training mask    | Listed as MIT. Verify on the model page.                         |
| [Amazon Berkeley Objects (ABO)](https://amazon-berkeley-objects.s3.amazonaws.com/index.html)           | Product photos (60k images)              | **CC BY-NC 4.0 (non-commercial)**                                |
| [Open Images](https://storage.googleapis.com/openimages/web/index.html)                                | General photos (30k images)              | Images CC BY 2.0 (per-image attribution in Open Images metadata) |
| [COCO val2017](https://cocodataset.org/#termsofuse), [DTD](https://www.robots.ox.ac.uk/~vgg/data/dtd/) | Background images pasted behind products | See their respective terms                                       |
| ResNet18 ImageNet weights (torchvision)                                                                | Initialization of the encoder            | See torchvision / ImageNet terms                                 |

**Evaluation only (not used for training):** AIM-500, P3M-500, DUTS-TE, DUT-OMRON, DIS5K (DIS-VD) and Finegrain Product Masks Lite,
via Hugging Face mirrors (`nobg/*`, `not-lain/DIS5K`, `finegrain/finegrain-product-masks-lite`). Each keeps its original license and terms; check them before reuse.

Because the training data includes ABO (non-commercial), this release is published under **CC BY-NC 4.0**.
If you need commercial use, check the terms of every source above first. This file is not legal advice.
