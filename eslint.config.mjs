import eslint from "@eslint/js";
import importX from "eslint-plugin-import-x";
import globals from "globals";
import security from "eslint-plugin-security";
import sonarjs from "eslint-plugin-sonarjs";
import unicorn from "eslint-plugin-unicorn";
import tseslint from "typescript-eslint";

const typedFiles = ["extensions/**/*.ts", "pi-overlay/*.ts"];

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "coverage/**",
      "packages/*/dist/**",
      "release-artifacts/**",
      "patches/**",
      "pi-overlay/versions/**",
      // Type-checked by upstream's tsgo inside a Pi source tree, where its imports resolve.
      "pi-overlay/skill-management.ts",
    ],
  },
  eslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  ...tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: typedFiles })),
  ...tseslint.configs.stylisticTypeChecked.map((config) => ({ ...config, files: typedFiles })),
  {
    files: ["extensions/**/*.{ts,mjs}", "pi-overlay/*.{ts,mjs}"],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "import-x": importX,
      security,
      sonarjs,
      unicorn,
    },
    rules: {
      "import-x/consistent-type-specifier-style": ["error", "prefer-top-level"],
      "import-x/no-duplicates": "error",
      "max-len": [
        "error",
        { code: 120, ignoreComments: true, ignoreStrings: true, ignoreTemplateLiterals: true, ignoreUrls: true },
      ],
      "security/detect-buffer-noassert": "error",
      "security/detect-child-process": "error",
      "security/detect-disable-mustache-escape": "error",
      "security/detect-eval-with-expression": "error",
      "security/detect-new-buffer": "error",
      "security/detect-no-csrf-before-method-override": "error",
      "security/detect-non-literal-regexp": "error",
      "security/detect-pseudoRandomBytes": "error",
      "sonarjs/cognitive-complexity": ["error", 15],
      "sonarjs/no-duplicated-branches": "error",
      "sonarjs/no-identical-conditions": "error",
      "sonarjs/no-identical-expressions": "error",
      "unicorn/consistent-function-scoping": "error",
      "unicorn/filename-case": ["error", { case: "kebabCase" }],
      "unicorn/no-abusive-eslint-disable": "error",
      "unicorn/prefer-node-protocol": "error",
    },
  },
  {
    files: typedFiles,
    rules: {
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/no-confusing-void-expression": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["extensions/**/*.test.mjs"],
    rules: {
      "sonarjs/no-duplicate-string": "off",
    },
  },
  {
    // The overlay compiles into the checksum-pinned Pi patches and their upgrade states, so a rule ESLint 10 added
    // does not justify regenerating them. Attach `cause` the next time the overlay changes for another reason.
    files: ["pi-overlay/*.ts"],
    rules: {
      "preserve-caught-error": "off",
    },
  },
);
