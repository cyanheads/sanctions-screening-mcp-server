# sanctions-screening-mcp-server - Directory Structure

Generated on: 2027-01-02 01:32:40

```text
sanctions-screening-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── mirror.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   ├── tool-defs-analysis/
│   │   └── SKILL.md
│   └── README.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── sanctions-screening-guide/
│       └── SKILL.md
├── src/
│   ├── cli/
│   │   └── mirror.ts
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── vet-counterparty.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── designation.resource.ts
│   │   │       ├── entity.resource.ts
│   │   │       ├── index.ts
│   │   │       └── sources.resource.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── _listing-notices.ts
│   │   │       ├── _shared.ts
│   │   │       ├── get-designation.tool.ts
│   │   │       ├── get-entity.tool.ts
│   │   │       ├── index.ts
│   │   │       ├── list-designations.tool.ts
│   │   │       ├── list-sources.tool.ts
│   │   │       ├── resolve-entity.tool.ts
│   │   │       ├── screen-identifier.tool.ts
│   │   │       ├── screen-name.tool.ts
│   │   │       └── trace-ownership.tool.ts
│   │   ├── normalize-inputs.ts
│   │   └── server-instructions.ts
│   ├── services/
│   │   └── screening/
│   │       ├── address-index.ts
│   │       ├── ca-ingest.ts
│   │       ├── ca-terror-ingest.ts
│   │       ├── candidate-pool.ts
│   │       ├── country-codes.ts
│   │       ├── cross-reference.ts
│   │       ├── csl-ingest.ts
│   │       ├── designation-listing.ts
│   │       ├── designation-parties.ts
│   │       ├── document-ingest.ts
│   │       ├── dod-1260h-ingest.ts
│   │       ├── eu-regulations.ts
│   │       ├── eu833-ingest.ts
│   │       ├── fincen-ingest.ts
│   │       ├── fixtures.ts
│   │       ├── gleif-ingest.ts
│   │       ├── gleif-sync.ts
│   │       ├── html-page.ts
│   │       ├── identifier-index.ts
│   │       ├── identifier-matching.ts
│   │       ├── index-build.ts
│   │       ├── ingest-validation.ts
│   │       ├── labelled-number.ts
│   │       ├── legal-forms.ts
│   │       ├── lei-checksum.ts
│   │       ├── mdb-ingest.ts
│   │       ├── name-reading.ts
│   │       ├── name-scoring.ts
│   │       ├── ofac-change-files.ts
│   │       ├── ofac-removal-store.ts
│   │       ├── ofac-removals-sync.ts
│   │       ├── program-values.ts
│   │       ├── published-name.ts
│   │       ├── sanctions-ingest.ts
│   │       ├── sanctions-refresh.ts
│   │       ├── scheduled-refresh-job.ts
│   │       ├── scheduled-refresh-process.ts
│   │       ├── schema.ts
│   │       ├── screening-service.ts
│   │       ├── source-fetch.ts
│   │       ├── source-harvest.ts
│   │       ├── text-matching.ts
│   │       ├── types.ts
│   │       ├── uflpa-ingest.ts
│   │       ├── xml-stream.ts
│   │       └── xml.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   ├── ofac-relationships.xml
│   │   └── uk-entity-details.xml
│   ├── fuzz/
│   │   ├── definition-surface.fuzz.test.ts
│   │   └── ingest-and-matcher.fuzz.test.ts
│   ├── integration/
│   │   ├── fixtures/
│   │   │   └── refresh-child.mjs
│   │   ├── _mirror-command.ts
│   │   ├── blank-optional-inputs.test.ts
│   │   ├── framework-adoption.test.ts
│   │   ├── input-normalization.test.ts
│   │   ├── matching-correctness.test.ts
│   │   ├── mirror-cli.test.ts
│   │   ├── mirror-refresh.test.ts
│   │   ├── mirror-upgrade.test.ts
│   │   ├── ownership-correctness.test.ts
│   │   ├── refresh-process.test.ts
│   │   ├── refresh-pruning.test.ts
│   │   ├── scheduled-refresh.test.ts
│   │   ├── sdk-v2-contracts.test.ts
│   │   ├── tool-state-contracts.test.ts
│   │   └── upstream-boundaries.test.ts
│   ├── prompts/
│   │   └── vet-counterparty.prompt.test.ts
│   ├── resources/
│   │   └── resource-contracts.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── _documents/
│   │   │   ├── all.ts
│   │   │   ├── ca_terror.ts
│   │   │   ├── ca.ts
│   │   │   ├── dhs_uflpa.ts
│   │   │   ├── dod_1260h.ts
│   │   │   ├── eu_833.ts
│   │   │   ├── fincen_sm.ts
│   │   │   └── mdb_debarred.ts
│   │   ├── _change-files.ts
│   │   ├── _csl-fixture.ts
│   │   ├── _eu-regulations.ts
│   │   ├── _gleif-publication.ts
│   │   ├── _harvests.ts
│   │   ├── _helpers.ts
│   │   ├── _linear-time.ts
│   │   ├── _lookup-corpus.ts
│   │   ├── ca-ingest.test.ts
│   │   ├── ca-terror-ingest.test.ts
│   │   ├── candidate-pool.test.ts
│   │   ├── country-codes.test.ts
│   │   ├── cross-reference.test.ts
│   │   ├── csl-ingest.test.ts
│   │   ├── document-ingest.test.ts
│   │   ├── dod-1260h-ingest.test.ts
│   │   ├── eu-regulations.test.ts
│   │   ├── eu833-ingest.test.ts
│   │   ├── fincen-ingest.test.ts
│   │   ├── gleif-sync.test.ts
│   │   ├── html-page.test.ts
│   │   ├── identifier-index.test.ts
│   │   ├── identifier-matching.test.ts
│   │   ├── ingest-parsers.test.ts
│   │   ├── ingest-validation.test.ts
│   │   ├── labelled-number.test.ts
│   │   ├── lei-checksum.test.ts
│   │   ├── lei-resolution.test.ts
│   │   ├── mdb-ingest.test.ts
│   │   ├── name-reading.test.ts
│   │   ├── name-scoring.test.ts
│   │   ├── ofac-change-files.test.ts
│   │   ├── ofac-removal-store.test.ts
│   │   ├── ofac-removals-sync.test.ts
│   │   ├── program-values.test.ts
│   │   ├── published-name.test.ts
│   │   ├── sanctions-sync.test.ts
│   │   ├── screening-service.test.ts
│   │   ├── source-fetch.test.ts
│   │   ├── source-harvest.test.ts
│   │   ├── text-matching.test.ts
│   │   ├── uflpa-ingest.test.ts
│   │   └── xml-stream.test.ts
│   ├── smoke/
│   │   ├── server-instructions.smoke.test.ts
│   │   └── surface.smoke.test.ts
│   └── tools/
│       ├── _listing.ts
│       ├── _markdown-readback.ts
│       ├── entity-cross-reference.test.ts
│       ├── format-parity.test.ts
│       ├── harvest-notices.test.ts
│       ├── identifier-validity.test.ts
│       ├── lei-checksum.test.ts
│       ├── list-designations-addresses.test.ts
│       ├── list-designations-dates.test.ts
│       ├── list-designations-programs.test.ts
│       ├── list-designations.test.ts
│       ├── reference-lookup.test.ts
│       ├── screen-identifier.test.ts
│       └── screening-tools.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
