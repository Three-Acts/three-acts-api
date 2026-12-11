import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**", "data/**", ".vercel/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { ecmaVersion: 2022, globals: globals.node } },
  {
    files: ["integration/static-site.test.mjs"],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ["src/domains/cms-schema/links.ts", "src/domains/cms-schema/seed/content.test.ts"],
    // Validators intentionally check ASCII control characters.
    rules: { "no-control-regex": "off" }
  },
  {
    files: ["src/services/enquiry/validation.js"],
    // Preserve the legacy validation expression byte-for-byte.
    rules: { "no-useless-escape": "off" }
  }
);
