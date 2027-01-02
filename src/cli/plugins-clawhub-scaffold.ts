import fs from "node:fs";
import path from "node:path";

export const PLUGIN_PACKAGE_FILES = [
  "dist",
  "openclaw.plugin.json",
  "README.md",
  "assets/icon.png",
];
export const CLAWHUB_VALIDATE = "clawhub package validate . --out .clawhub-validation";
export const CLAWHUB_GUIDANCE = `## Plugin artwork and validation

Reuse appropriate brand artwork you have permission to use. If none is available, ask the user for artwork or generate an icon that represents the plugin. Save it as \`assets/icon.png\` at the package root (PNG, at most 512 KiB; a square 512×512 image is recommended). Keep that path in \`package.json\` under \`files\`.

Run \`npm run validate\` to build the plugin and run \`${CLAWHUB_VALIDATE}\`. Check the actual archive before publishing:

\`\`\`sh
archive=$(npm pack --ignore-scripts --silent)
tar -tf "$archive" | grep -Fx 'package/assets/icon.png'
\`\`\`

The manual ClawHub Publish workflow builds and validates the packed plugin. Start with the default dry run; configure trusted publishing before publishing a release.`;

const CLAWHUB_PACKAGE_PUBLISH_WORKFLOW_REF = "5aa9ab8c76673cc49a95121c52e2b60d48299f74";

const workflow = `name: ClawHub Publish

on:
  workflow_dispatch:
    inputs:
      dry_run:
        description: Preview without publishing
        required: true
        type: boolean
        default: true

permissions: {}

jobs:
  pack:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version: 24
          package-manager-cache: false
      - run: npm install --ignore-scripts
      - run: npm run build
      - run: |
          mkdir -p "$RUNNER_TEMP/plugin-package"
          npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/plugin-package"
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: plugin-package
          path: \${{ runner.temp }}/plugin-package/*.tgz
          if-no-files-found: error

  publish:
    needs: pack
    permissions:
      actions: read
      contents: read
      id-token: write
    uses: openclaw/clawhub/.github/workflows/package-publish.yml@${CLAWHUB_PACKAGE_PUBLISH_WORKFLOW_REF}
    with:
      package_artifact_name: plugin-package
      dry_run: \${{ inputs.dry_run }}
`;

export function writeClawHubWorkflow(rootDir: string): void {
  const directory = path.join(rootDir, ".github/workflows");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "clawhub-publish.yml"), workflow);
}
