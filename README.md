<div align="center">
  <img src="public/favicon.svg" width="96" alt="">
  <h1>你怎么糊了</h1>
  <p>让一部分像素先清楚起来。</p>
  <p>
    <a href="https://autumnsonsweet.github.io/WhyAreYouBlurry/"><b>在线使用</b></a> |
    <a href="README.en.md">English</a>
  </p>
  <br>
  <img src="docs/zh-desktop.webp" width="720" alt="一张合照压到 100 KB：人保持清晰，背景是糊的">
</div>

<br>

为了证明图片里是什么，保障重点部分的清晰，便利图片上传，维护文件大小上限，制作本工具。

主体应当清晰，背景可以模糊。情节严重的，用纯色盖住。

图片在浏览器里处理，不会发到服务器。

## 命令行

需要 Node 24，先执行 `npm ci`。

```sh
node src/cli/main.ts 照片.jpg --max 100KB
node src/cli/main.ts --help
```

## 本地运行

```sh
npm ci
npm run dev    # http://localhost:5173/
```

## 许可

代码采用 [MIT 许可证](LICENSE)。“选择主体”用的 Eraser 模型采用 CC BY-NC 4.0 许可，只能用于非商业用途。示例照片等其他内容见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
