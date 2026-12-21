<div align="center">
  <img src="public/favicon.svg" width="96" alt="">
  <h1>Why Are You Blurry?</h1>
  <p>Let some of the pixels get sharp first.</p>
  <p>
    <a href="https://autumnsonsweet.github.io/WhyAreYouBlurry/"><b>Try it</b></a> |
    <a href="README.md">简体中文</a>
  </p>
  <br>
  <img src="docs/zh-desktop.webp" width="720" alt="A group photo squeezed into 100 KB, with the people sharp and the background blurred">
</div>

<br>

This tool is made to establish what is in a picture, safeguard the sharpness of the parts that matter, facilitate uploads, and uphold limits on file size.

The subject shall be sharp. The background may be blurred. In serious cases, it shall be covered with a plain color.

Pictures are processed in your browser and are not sent to any server. The page is in Chinese.

## Command line

You need Node 24. Run `npm ci` first.

```sh
node src/cli/main.ts photo.jpg --max 100KB
node src/cli/main.ts --help
```

## Run locally

```sh
npm ci
npm run dev    # http://localhost:5173/
```

## License

The code is released under the [MIT License](LICENSE). The Eraser model that selects the subject is under CC BY-NC 4.0, for non-commercial use only. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the sample photo and the rest.
