module.exports = {
  root: true,
  env: {
    es6: true,
    node: true,
  },
  extends: [
    "eslint:recommended",
    "plugin:import/errors",
    "plugin:import/warnings",
    "plugin:import/typescript",
    "google",
    "plugin:@typescript-eslint/recommended",
  ],
  parser: "@typescript-eslint/parser",
  parserOptions: {
    project: ["tsconfig.json", "tsconfig.dev.json"],
    sourceType: "module",
  },
  ignorePatterns: [
    "/lib/**/*", // Ignore built files.
    "/generated/**/*", // Ignore generated files.
    "/scripts/**/*", // Node admin scripts (plain JS, run by hand).
    "/test/**/*", // Emulator test (plain JS).
  ],
  plugins: [
    "@typescript-eslint",
    "import",
  ],
  rules: {
    "quotes": ["error", "double"],
    "import/no-unresolved": 0,
    "indent": "off",
    // Relaxed so machine-generated aggregation code deploys cleanly.
    // Correctness rules (no-unused-vars, etc.) stay ON.
    "max-len": "off",
    "require-jsdoc": "off",
    "valid-jsdoc": "off",
    "object-curly-spacing": "off",
    "comma-dangle": "off",
    "operator-linebreak": "off",
    "camelcase": "off",
    "new-cap": "off",
    "quote-props": "off",
    "@typescript-eslint/no-explicit-any": "off",
  },
};
