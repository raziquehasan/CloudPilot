import { DescribeInstancesCommand, EC2Client, type DescribeInstancesCommandOutput } from "@aws-sdk/client-ec2";
import { GetCallerIdentityCommand, STSClient, type GetCallerIdentityCommandOutput } from "@aws-sdk/client-sts";
import { fromInstanceMetadata } from "@aws-sdk/credential-providers";

export const INVENTORY_REGION = "ap-southeast-2";
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const DEADLINE_MS = 8_000;

const errors = {
  DISABLED: "AWS inventory is disabled.",
  CREDENTIALS: "EC2 instance credentials are unavailable.",
  DENIED: "AWS inventory access was denied.",
  TIMEOUT: "AWS inventory request timed out.",
  INVALID_RESPONSE: "AWS inventory returned an invalid response.",
  UNAVAILABLE: "AWS inventory is unavailable.",
} as const;

export class AwsInventoryError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
    this.name = "AwsInventoryError";
  }
}

export interface InventoryClients {
  identity(signal: AbortSignal): Promise<Pick<GetCallerIdentityCommandOutput, "Account" | "Arn">>;
  describe(token: string | undefined, signal: AbortSignal): Promise<Pick<DescribeInstancesCommandOutput, "Reservations" | "NextToken">>;
}

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function sdkClients(region: string): InventoryClients {
  const metadata = fromInstanceMetadata({
    ec2MetadataV1Disabled: true, timeout: 750, maxRetries: 0, logger: silent,
  });
  const credentials = async () => {
    if (process.env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === "true" ||
        process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT ||
        process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE) throw new AwsInventoryError("CREDENTIALS");
    try {
      const result = await metadata();
      const originalExpiration = (result as typeof result & { originalExpiration?: Date }).originalExpiration;
      const expiration = originalExpiration ?? result.expiration;
      if (!result.sessionToken || !expiration || expiration.getTime() <= Date.now()) {
        throw new AwsInventoryError("CREDENTIALS");
      }
      return result;
    } catch {
      throw new AwsInventoryError("CREDENTIALS");
    }
  };
  const configuration = { region, credentials, maxAttempts: 2, retryMode: "standard", ignoreConfiguredEndpointUrls: true, logger: silent };
  const sts = new STSClient(configuration);
  const ec2 = new EC2Client(configuration);
  return {
    identity: signal => sts.send(new GetCallerIdentityCommand({}), { abortSignal: signal }),
    describe: (token, signal) => ec2.send(new DescribeInstancesCommand({
      MaxResults: PAGE_SIZE,
      ...(token === undefined ? {} : { NextToken: token }),
    }), { abortSignal: signal }),
  };
}

function normalizeError(error: unknown): AwsInventoryError {
  if (error instanceof AwsInventoryError) return error;
  const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
  switch (name) {
    case "AccessDenied":
    case "AccessDeniedException":
    case "UnauthorizedOperation":
    case "ForbiddenException":
      return new AwsInventoryError("DENIED");
    case "CredentialsProviderError":
    case "ExpiredToken":
    case "ExpiredTokenException":
    case "InvalidClientTokenId":
    case "UnrecognizedClientException":
    case "AuthFailure":
      return new AwsInventoryError("CREDENTIALS");
    case "AbortError":
    case "TimeoutError":
    case "RequestTimeout":
    case "RequestTimeoutException":
      return new AwsInventoryError("TIMEOUT");
    default:
      return new AwsInventoryError("UNAVAILABLE");
  }
}

const states = new Set(["pending", "running", "shutting-down", "terminated", "stopping", "stopped"]);

export function createAwsInventory(
  settings: { enabled: boolean; region: typeof INVENTORY_REGION },
  factory: (region: string) => InventoryClients = sdkClients,
  deadlineMs = DEADLINE_MS,
) {
  let clients: InventoryClients | undefined;

  async function execute<T>(operation: (client: InventoryClients, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!settings.enabled) throw new AwsInventoryError("DISABLED");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new AwsInventoryError("TIMEOUT"));
        }, deadlineMs);
      });
      return await Promise.race([operation(clients ??= factory(settings.region), controller.signal), deadline]);
    } catch (error) {
      throw normalizeError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    verifyIdentity: () => execute(async (client, signal) => {
      const { Account, Arn } = await client.identity(signal);
      const match = /^arn:aws:sts::(\d{12}):assumed-role\/([\w+=,.@-]{1,64})\/[\w+=,.@-]{1,64}$/u.exec(Arn ?? "");
      if (!match || Account !== match[1] || !match[2]) throw new AwsInventoryError("INVALID_RESPONSE");
      return { accountId: Account, roleName: match[2], region: settings.region };
    }),

    listInstances: () => execute(async (client, signal) => {
      const instances = new Map<string, { id: string; type: string | null; state: string | null }>();
      const seen = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        signal.throwIfAborted();
        const response = await client.describe(token, signal);
        signal.throwIfAborted();
        let count = 0;
        for (const reservation of response.Reservations ?? []) {
          for (const item of reservation.Instances ?? []) {
            if (++count > PAGE_SIZE) throw new AwsInventoryError("INVALID_RESPONSE");
            const id = item.InstanceId;
            if (!id || !/^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u.test(id)) continue;
            const type = item.InstanceType;
            const state = item.State?.Name;
            instances.set(id, {
              id,
              type: type && /^[a-z0-9-]{1,24}\.[a-z0-9-]{1,24}$/u.test(type) ? type : null,
              state: state && states.has(state) ? state : null,
            });
          }
        }
        token = response.NextToken;
        if (!token) break;
        if (token.length > 8_192 || seen.has(token)) throw new AwsInventoryError("INVALID_RESPONSE");
        seen.add(token);
      }
      return { region: settings.region, instances: [...instances.values()], truncated: Boolean(token) };
    }),
  };
}
