/** Workspace-relative source provenance. Positions use one-based coordinates. */
export interface Source {
  path: string;
  line?: number;
  column?: number;
  symbol?: string;
}

export type Stack = 'view' | 'serve' | 'shared';
export type NodeKind =
  | 'feature' | 'file' | 'symbol' | 'component' | 'composable' | 'store'
  | 'route' | 'operation' | 'api' | 'contract' | 'permission' | 'rule'
  | 'acceptance' | 'test' | 'package' | 'external';
export type EdgeKind =
  | 'owns' | 'imports' | 'calls' | 'depends_on' | 'renders' | 'implements'
  | 'uses_contract' | 'exposes_api' | 'consumes_api' | 'requires_permission'
  | 'verifies' | 'invalidates';

export interface GraphNode {
  id: string;
  kind: NodeKind;
  stack: Stack;
  label: string;
  featureId?: string;
  source?: Source;
  metadata?: Record<string, unknown>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  certainty: 'declared' | 'resolved' | 'inferred' | 'unknown';
  evidence: Array<{ reason: string; source?: Source }>;
}

export type DiagnosticCategory =
  | 'schema' | 'architecture' | 'graph' | 'generation'
  | 'test' | 'security' | 'runtime' | 'tooling';

export interface Diagnostic {
  schemaVersion: '1.1';
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  category: DiagnosticCategory;
  location?: Source;
  evidence: string[];
  rule?: string;
  suggestedFix?: {
    description: string;
    certainty: 'confirmed' | 'candidate';
    autoFixable: boolean;
  };
}

export interface FeatureSummary {
  id: string;
  stack: 'view' | 'serve';
  source: Source;
}

export interface Analysis {
  nodes: GraphNode[];
  edges: GraphEdge[];
  diagnostics: Diagnostic[];
}

export interface Graph extends Analysis {
  schemaVersion: '1.0';
  revision: string;
  features: FeatureSummary[];
}

export interface ProjectConfig {
  schemaVersion: '1.0';
  stack: 'view' | 'serve' | 'full';
  openapi: string;
  frontend?: string;
  backend?: string;
}
