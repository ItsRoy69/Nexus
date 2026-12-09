// C8 as the orchestrator sees it. Two implementations: the HTTP client for the real fleet, and the
// in-process fake fleet (STUB_FLEET=1), which is labelled "stub" wherever it shows.
import type {
  CancelRunRequest,
  CloseRunRequest,
  CreateRunRequest,
  DispatchRequest,
  DispatchResponse,
  EnrolmentTokenRequest,
  EnrolmentTokenResponse,
  ExpandRequest,
  NodeInfo,
  Run,
  SandboxRequest,
  Step,
} from "@nexus/contracts";

export interface FleetClient {
  readonly engine: "fleet" | "stub";
  getNodes(siteId: string): Promise<NodeInfo[]>;
  expand(req: ExpandRequest): Promise<Step[]>;
  createRun(req: CreateRunRequest): Promise<Run>;
  getRun(runId: string): Promise<Run>;
  dispatch(runId: string, req: DispatchRequest): Promise<DispatchResponse>;
  startNow(runId: string): Promise<Run>;
  cancel(runId: string, req: CancelRunRequest): Promise<Run>;
  close(runId: string, req: CloseRunRequest): Promise<Run>;
  attachSandbox(siteId: string, req: SandboxRequest): Promise<NodeInfo[]>;
  createEnrolmentToken(siteId: string, req: EnrolmentTokenRequest): Promise<EnrolmentTokenResponse>;
  deleteSite(siteId: string): Promise<void>;
}
