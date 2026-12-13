const explanations = new Map<string, [message: string, action: string]>([
  ['OCF-SCHEMA-JSON', ['A feature manifest cannot be parsed as strict JSON.', 'Correct the JSON syntax and remove repeated keys.']],
  ['OCF-SCHEMA-MANIFEST', ['A feature manifest does not match the protocol schema.', 'Use the diagnostic fields to fix the manifest against feature.schema.json.']],
  ['OCF-SCHEMA-DUPLICATE', ['Two declarations use an identity that must be unique.', 'Use the evidence paths to give each declaration its own identity.']],
  ['OCF-SCHEMA-REFERENCE', ['A feature source reference cannot be resolved.', 'Use an existing feature-relative file and its declared symbol.']],
  ['OCF-SCHEMA-STACK', ['A feature is declared for a stack different from its source root.', 'Move the feature to its configured stack root or fix the stack field.']],
  ['OCF-GRAPH-OPENAPI', ['The shared contract could not be indexed.', 'Validate the OpenAPI JSON and give each operation a unique operationId.']],
  ['OCF-GRAPH-MISSING-API', ['An operation references an unknown HTTP operation.', 'Use the canonical operationId in api/openapi.json.']],
  ['OCF-GRAPH-MISSING-SYMBOL', ['Static analysis did not find a declared symbol.', 'Check the reference, the exported name and the analyzer configuration.']],
  ['OCF-GRAPH-MISSING-DEPENDENCY', ['A dependency refers to an unknown feature.', 'Use the qualified ID of a discovered feature.']],
  ['OCF-GRAPH-GO-ANALYZER', ['The local Go analyzer could not run.', 'Build the pinned analyzer and install the project Go dependencies.']],
  ['OCF-GRAPH-GO-LOAD', ['The Go toolchain could not load part of the program.', 'Run go test ./... using the same module and target.']],
  ['OCF-GRAPH-GO-PROTOCOL', ['The Go analyzer returned an incompatible result.', 'Rebuild the analyzer from the same OCF version as the CLI.']],
  ['OCF-GRAPH-STALE', ['Project inputs changed during the scan.', 'Scan the stable project again before relying on the result.']],
  ['OCF-GRAPH-TS-CONFIG', ['The TypeScript project could not be resolved inside its source root.', 'Check tsconfig paths and run the native type checker.']],
  ['OCF-GRAPH-TS-SFC', ['Static analysis found an unsupported or invalid Vue component block.', 'Check the component with native Vue tooling and run broader verification.']],
  ['OCF-GRAPH-TS-UNKNOWN', ['Static analysis could not identify the target of a reference.', 'Use broader verification when the reference affects the change.']],
  ['OCF-ARCH-CROSS-STACK-REFERENCE', ['A direct source reference crosses stack boundaries.', 'Connect the frontend and backend through the shared HTTP contract.']],
  ['OCF-ARCH-FEATURE-CYCLE', ['Several features form a dependency cycle.', 'Move shared logic to an appropriate lower layer or remove the dependency.']],
  ['OCF-ARCH-OWNERSHIP-CYCLE', ['Ownership forms a cycle.', 'Make ownership flow from the owning feature to its declarations and source.']],
  ['OCF-ARCH-LAYER-DIRECTION', ['A source reference goes against the permitted dependency direction.', 'Move wiring to the composition root or move shared logic to its owning layer.']],
  ['OCF-ARCH-PRIVATE-REFERENCE', ['A cross-feature reference uses a private file or symbol.', 'Use the target feature entrypoint and a declared public symbol.']],
  ['OCF-ARCH-UNDECLARED-DEPENDENCY', ['A feature has a source dependency missing from its manifest.', 'Declare the dependency or remove the cross-feature reference.']],
  ['OCF-GEN-CHANGED', ['An artifact changed during publication.', 'Check the current file and retry from stable inputs.']],
  ['OCF-GEN-DUPLICATE', ['The generator found conflicting declarations.', 'Use distinct route paths and operation identities.']],
  ['OCF-GEN-OPENAPI', ['The Go generator requires a local OpenAPI document with local references.', 'Check the OpenAPI version and resolve external references before generation.']],
  ['OCF-GEN-OWNERSHIP', ['A proposed generated output would replace authored source.', 'Preserve that source and resolve the output collision.']],
  ['OCF-GEN-PATH', ['A generated path cannot be safely resolved in the workspace.', 'Check the configured directories and their symlink targets.']],
  ['OCF-GEN-ROUTE', ['A declared route path is invalid.', 'Use a Vue Router path supported by the route manifest.']],
  ['OCF-GEN-SOURCE', ['A manifest source reference is invalid or missing.', 'Check the file location and symbol before rerunning generation.']],
  ['OCF-GEN-TOOL', ['The pinned Go code generator could not complete.', 'Check Go availability, the contract and the supported generation platform.']],
]);

/** Explains an OCF diagnostic code without loading project source. */
export function explainDiagnostic(code: string) {
  const explanation = explanations.get(code);
  if (!explanation) return undefined;
  const [message, action] = explanation;
  return { schemaVersion: '1.0', code, message, action };
}
