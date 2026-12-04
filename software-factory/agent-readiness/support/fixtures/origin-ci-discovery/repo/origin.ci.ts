export default {
  name: "origin-ci-discovery",
  steps: [
    { name: "install", run: "npm ci" },
    { name: "lint", run: "npm run lint" },
    { name: "build", run: "npm run build" },
    { name: "test", run: "npm test" },
  ],
};
