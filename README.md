# LiteLLM

A LiteLLM proxy as a model provider: sign in with the proxy's address and a key, and its models are discovered from the proxy and offered to every session.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` runs the view in a page of a real browser: it needs Chrome or Chromium (`CHROMIUM_BIN` names one it
doesn't find by itself).
