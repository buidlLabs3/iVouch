import type { AppConfig } from "../config.js";

export interface ProvisionedFiberNode {
  rpcUrl: string;
  pubkey: string;
}

const RAILWAY_GRAPHQL = "https://backboard.railway.com/graphql/v2";
const FIBER_IMAGE = "griffsys254/vouch-fiber:latest";

const gql = async (token: string, query: string, variables: Record<string, unknown>): Promise<any> => {
  const response = await fetch(RAILWAY_GRAPHQL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) {
    throw new Error("Railway API returned HTTP " + response.status + ".");
  }
  const payload = await response.json() as { data?: any; errors?: Array<{ message: string }> };
  if (payload.errors?.length) {
    throw new Error("Railway API error: " + payload.errors.map((error) => error.message).join("; "));
  }
  return payload.data;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RailwayProvisioner {
  private readonly config: AppConfig;

  public constructor(config: AppConfig) {
    this.config = config;
  }

  public isConfigured(): boolean {
    return Boolean(this.config.railwayApiToken && this.config.railwayProjectId);
  }

  public async provision(userId: string): Promise<ProvisionedFiberNode> {
    const token = this.config.railwayApiToken;
    const projectId = this.config.railwayProjectId;
    if (!token || !projectId) {
      throw new Error("railway_provisioning_not_configured: RAILWAY_API_TOKEN and RAILWAY_PROJECT_ID are required.");
    }
    const password = this.config.fiberSecretKeyPassword ?? "local-vouch-fiber-password";
    const environmentName = this.config.railwayEnvironment ?? "production";

    // Resolve the target environment id.
    const projectData = await gql(token, "query Project($id: String!) { project(id: $id) { environments { edges { node { id name } } } } }", { id: projectId });
    const edges = projectData?.project?.environments?.edges ?? [];
    const envNode = edges.map((edge: any) => edge.node).find((node: any) => node.name === environmentName) ?? edges[0]?.node;
    if (!envNode?.id) {
      throw new Error("Railway environment not found: " + environmentName);
    }
    const environmentId = envNode.id as string;

    const serviceName = "vouch-fiber-" + userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toLowerCase();

    // Remove any stale service with the same name so provisioning is idempotent
    // and always uses the current Fiber image.
    const existingServices = await gql(token, "query Project($id: String!) { project(id: $id) { services { edges { node { id name } } } } }", { id: projectId });
    const stale = (existingServices?.project?.services?.edges ?? [])
      .map((edge: any) => edge.node)
      .find((node: any) => node?.name === serviceName);
    if (stale?.id) {
      await gql(token, "mutation ServiceDelete($id: String!) { serviceDelete(id: $id) }", { id: stale.id });
    }

    // Create the service from the Fiber Docker image.
    const createData = await gql(token, "mutation ServiceCreate($input: ServiceCreateInput!) { serviceCreate(input: $input) { id name } }", {
      input: { projectId, name: serviceName, source: { image: FIBER_IMAGE } }
    });
    const serviceId = createData?.serviceCreate?.id as string;
    if (!serviceId) throw new Error("Railway did not return a service id.");

    // Create a TCP proxy for P2P on port 8228 first, so its address can be
    // announced by the node and used for inbound channel funding.
    let announcedAddr = "";
    try {
      const tcpData = await gql(token, "mutation TcpProxyCreate($input: TCPProxyCreateInput!) { tcpProxyCreate(input: $input) { id domain proxyPort } }", {
        input: { serviceId, environmentId, applicationPort: 8228 }
      });
      const tcpDomain = tcpData?.tcpProxyCreate?.domain as string | undefined;
      const tcpPort = tcpData?.tcpProxyCreate?.proxyPort as number | undefined;
      if (tcpDomain && tcpPort) {
        announcedAddr = "/dns4/" + tcpDomain.replace(/^https?:\/\//, "").replace(/\/$/, "") + "/tcp/" + tcpPort;
      }
    } catch {
      // TCP proxy creation is optional; payouts may need manual channel setup.
    }

    // Set the Fiber password variable, the auto-accept contribution, and the
    // announced address. A zero (or tiny) contribution keeps the acceptor from
    // needing its own CKB balance, so channels can be opened to nodes with
    // empty wallets.
    const variables: Record<string, string> = {
      FIBER_SECRET_KEY_PASSWORD: password,
      FIBER_AUTO_ACCEPT_CHANNEL_CKB_FUNDING_AMOUNT: "10000000000"
    };
    if (announcedAddr) {
      variables.FIBER_ANNOUNCED_ADDR = announcedAddr;
    }
    await gql(token, "mutation VariableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }", {
      input: { projectId, environmentId, serviceId, variables }
    });

    // Create a volume for key persistence (best effort).
    try {
      await gql(token, "mutation VolumeCreate($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }", {
        input: { projectId, environmentId, serviceId, mountPath: "/fiber" }
      });
    } catch {
      // Volume creation is optional; continue.
    }

    // Create an HTTP domain for RPC access on port 8227.
    const domainData = await gql(token, "mutation ServiceDomainCreate($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { id domain } }", {
      input: { serviceId, environmentId, targetPort: 8227 }
    });
    const domain = domainData?.serviceDomainCreate?.domain as string;
    if (!domain) throw new Error("Railway did not return a service domain.");
    const rpcUrl = "https://" + domain.replace(/^https?:\/\//, "").replace(/\/$/, "");

    // Wait for the node to report a pubkey.
    let pubkey: string | null = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(5000);
      try {
        const response = await fetch(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
          signal: AbortSignal.timeout(10000)
        });
        const payload = await response.json() as { result?: { pubkey?: string } };
        if (payload.result?.pubkey) {
          pubkey = payload.result.pubkey;
          break;
        }
      } catch {
        // Node not ready yet.
      }
    }
    if (!pubkey) {
      throw new Error("Provisioned node did not report a pubkey in time: " + rpcUrl);
    }

    return { rpcUrl, pubkey };
  }
}
