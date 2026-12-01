import {
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  EC2Client,
} from "@aws-sdk/client-ec2";
import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  GetBucketLocationCommand,
  ListBucketsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  AssumeRoleCommand,
  GetCallerIdentityCommand,
  STSClient,
} from "@aws-sdk/client-sts";
import { fromInstanceMetadata } from "@aws-sdk/credential-providers";

export const INVENTORY_REGION = "ap-southeast-2";
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const MAX_BUCKETS = 100;
const DEADLINE_MS = 8_000;

const publicErrors = {
  DISABLED: "AWS inventory is disabled.",
  NOT_CONFIGURED: "Connect an AWS role for this workspace before viewing inventory.",
  CREDENTIALS: "AWS role credentials are unavailable. Check the CloudPilot host role configuration.",
  DENIED: "The AWS role is missing read-only inventory permissions.",
  IDENTITY_MISMATCH: "The AWS role identity does not match this workspace connection.",
  TIMEOUT: "AWS inventory request timed out. Try again.",
  INVALID_RESPONSE: "AWS inventory returned an invalid response.",
  UNAVAILABLE: "AWS inventory is temporarily unavailable. Try again later.",
} as const;

export class WorkspaceInventoryError extends Error {
  constructor(readonly code: keyof typeof publicErrors) {
    super(publicErrors[code]);
    this.name = "WorkspaceInventoryError";
  }
}

export interface AwsWorkspaceBinding {
  workspaceId: string;
  roleArn: string;
  accountId: string;
  externalId: string;
  region: string;
}

export interface InventoryClients {
  identity(signal: AbortSignal): Promise<{ Account?: string | undefined; Arn?: string | undefined }>;
  instances(token: string | undefined, signal: AbortSignal): Promise<{
    Reservations?: Array<{ Instances?: unknown[] | undefined }> | undefined;
    NextToken?: string | undefined;
  }>;
  vpcs(token: string | undefined, signal: AbortSignal): Promise<{ Vpcs?: unknown[] | undefined; NextToken?: string | undefined }>;
  subnets(token: string | undefined, signal: AbortSignal): Promise<{ Subnets?: unknown[] | undefined; NextToken?: string | undefined }>;
  securityGroups(token: string | undefined, signal: AbortSignal): Promise<{ SecurityGroups?: unknown[] | undefined; NextToken?: string | undefined }>;
  buckets(signal: AbortSignal): Promise<{ Buckets?: unknown[] | undefined; ContinuationToken?: string | undefined }>;
  bucketRegion(name: string, signal: AbortSignal): Promise<string | null>;
  alarms(token: string | undefined, signal: AbortSignal): Promise<{ MetricAlarms?: unknown[] | undefined; NextToken?: string | undefined }>;
  metrics(instanceIds: string[], start: Date, end: Date, signal: AbortSignal): Promise<Array<{
    id: string;
    label: string;
    points: Array<{ timestamp: string; value: number }>;
  }>>;
}

export type ClientFactory = (
  binding: AwsWorkspaceBinding,
  signal: AbortSignal,
) => Promise<InventoryClients>;

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function normalizeFailure(error: unknown): WorkspaceInventoryError {
  if (error instanceof WorkspaceInventoryError) return error;
  const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
  if (name === "AccessDenied" || name === "AccessDeniedException" || name === "UnauthorizedOperation" || name === "ForbiddenException") {
    return new WorkspaceInventoryError("DENIED");
  }
  if (name === "CredentialsProviderError" || name === "ExpiredToken" || name === "ExpiredTokenException" || name === "InvalidClientTokenId" || name === "UnrecognizedClientException") {
    return new WorkspaceInventoryError("CREDENTIALS");
  }
  if (name === "AbortError" || name === "TimeoutError" || name === "RequestTimeout" || name === "RequestTimeoutException") {
    return new WorkspaceInventoryError("TIMEOUT");
  }
  return new WorkspaceInventoryError("UNAVAILABLE");
}

async function sdkClientFactory(binding: AwsWorkspaceBinding, signal: AbortSignal): Promise<InventoryClients> {
  if (
    process.env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === "true" ||
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT ||
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE
  ) throw new WorkspaceInventoryError("CREDENTIALS");

  const metadataCredentials = fromInstanceMetadata({
    ec2MetadataV1Disabled: true,
    timeout: 750,
    maxRetries: 0,
    logger: silent,
  });
  let source;
  try {
    source = await metadataCredentials();
  } catch {
    throw new WorkspaceInventoryError("CREDENTIALS");
  }
  const sourceExpiration = (source as typeof source & { originalExpiration?: Date }).originalExpiration ?? source.expiration;
  if (!source.sessionToken || !sourceExpiration || sourceExpiration.getTime() <= Date.now()) {
    throw new WorkspaceInventoryError("CREDENTIALS");
  }

  const sts = new STSClient({
    region: binding.region,
    credentials: async () => source,
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    logger: silent,
  });
  let assumed;
  try {
    const response = await sts.send(new AssumeRoleCommand({
      RoleArn: binding.roleArn,
      ExternalId: binding.externalId,
      RoleSessionName: `cloudpilot-${binding.workspaceId.slice(0, 8)}`,
      DurationSeconds: 900,
      Policy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Action: [
            "ec2:DescribeInstances", "ec2:DescribeVpcs", "ec2:DescribeSubnets", "ec2:DescribeSecurityGroups",
            "s3:ListAllMyBuckets", "s3:GetBucketLocation",
            "cloudwatch:DescribeAlarms", "cloudwatch:GetMetricData", "sts:GetCallerIdentity",
          ],
          Resource: "*",
        }],
      }),
    }), { abortSignal: signal });
    assumed = response.Credentials;
  } catch (error) {
    throw normalizeFailure(error);
  }
  if (!assumed?.AccessKeyId || !assumed.SecretAccessKey || !assumed.SessionToken || !assumed.Expiration || assumed.Expiration.getTime() <= Date.now() + 60_000) {
    throw new WorkspaceInventoryError("CREDENTIALS");
  }
  const credentials = {
    accessKeyId: assumed.AccessKeyId,
    secretAccessKey: assumed.SecretAccessKey,
    sessionToken: assumed.SessionToken,
    expiration: assumed.Expiration,
  };
  const config = {
    region: binding.region,
    credentials,
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    logger: silent,
  };
  const scopedSts = new STSClient(config);
  const ec2 = new EC2Client(config);
  const s3 = new S3Client({ ...config, followRegionRedirects: true });
  const cloudwatch = new CloudWatchClient(config);
  return {
    identity: async abortSignal => {
      const { Account, Arn } = await scopedSts.send(new GetCallerIdentityCommand({}), { abortSignal });
      return { Account, Arn };
    },
    instances: async (token, abortSignal) => {
      const response = await ec2.send(new DescribeInstancesCommand({
        MaxResults: PAGE_SIZE,
        ...(token ? { NextToken: token } : {}),
      }), { abortSignal });
      return { Reservations: response.Reservations, NextToken: response.NextToken };
    },
    vpcs: async (token, abortSignal) => {
      const { Vpcs, NextToken } = await ec2.send(new DescribeVpcsCommand({ MaxResults: PAGE_SIZE, ...(token ? { NextToken: token } : {}) }), { abortSignal });
      return { Vpcs, NextToken };
    },
    subnets: async (token, abortSignal) => {
      const { Subnets, NextToken } = await ec2.send(new DescribeSubnetsCommand({ MaxResults: PAGE_SIZE, ...(token ? { NextToken: token } : {}) }), { abortSignal });
      return { Subnets, NextToken };
    },
    securityGroups: async (token, abortSignal) => {
      const { SecurityGroups, NextToken } = await ec2.send(new DescribeSecurityGroupsCommand({ MaxResults: PAGE_SIZE, ...(token ? { NextToken: token } : {}) }), { abortSignal });
      return { SecurityGroups, NextToken };
    },
    buckets: async abortSignal => {
      const { Buckets, ContinuationToken } = await s3.send(new ListBucketsCommand({ MaxBuckets: MAX_BUCKETS }), { abortSignal });
      return { Buckets, ContinuationToken };
    },
    bucketRegion: async (name, abortSignal) => {
      const { LocationConstraint } = await s3.send(new GetBucketLocationCommand({ Bucket: name }), { abortSignal });
      return LocationConstraint ?? "us-east-1";
    },
    alarms: async (token, abortSignal) => {
      const { MetricAlarms, NextToken } = await cloudwatch.send(new DescribeAlarmsCommand({
        MaxRecords: PAGE_SIZE,
        ...(token ? { NextToken: token } : {}),
      }), { abortSignal });
      return { MetricAlarms, NextToken };
    },
    metrics: async (instanceIds, start, end, abortSignal) => {
      if (!instanceIds.length) return [];
      const period = Math.max(300, Math.ceil((end.getTime() - start.getTime()) / 17_280_000) * 60);
      const queries = instanceIds.slice(0, 8).flatMap((instanceId, index) => [
        {
          Id: `cpu${index}`,
          Label: `${instanceId} · CPU utilization`,
          MetricStat: { Metric: { Namespace: "AWS/EC2", MetricName: "CPUUtilization", Dimensions: [{ Name: "InstanceId", Value: instanceId }] }, Period: period, Stat: "Average" },
          ReturnData: true,
        },
        {
          Id: `net${index}`,
          Label: `${instanceId} · Network in`,
          MetricStat: { Metric: { Namespace: "AWS/EC2", MetricName: "NetworkIn", Dimensions: [{ Name: "InstanceId", Value: instanceId }] }, Period: period, Stat: "Average" },
          ReturnData: true,
        },
      ]);
      const { MetricDataResults } = await cloudwatch.send(new GetMetricDataCommand({
        MetricDataQueries: queries,
        StartTime: start,
        EndTime: end,
        ScanBy: "TimestampAscending",
      }), { abortSignal });
      return (MetricDataResults ?? []).slice(0, 16).map(result => ({
        id: result.Id ?? "",
        label: result.Label ?? "CloudWatch metric",
        points: (result.Timestamps ?? []).slice(0, 288).flatMap((timestamp, index) => {
          const value = result.Values?.[index];
          return timestamp && typeof value === "number" && Number.isFinite(value)
            ? [{ timestamp: timestamp.toISOString(), value }]
            : [];
        }),
      }));
    },
  };
}

const nameTag = (tags: unknown) => {
  if (!Array.isArray(tags)) return null;
  const tag = tags.find(item => item && typeof item === "object" && (item as Record<string, unknown>).Key === "Name");
  const value = tag && typeof tag === "object" ? (tag as Record<string, unknown>).Value : null;
  return typeof value === "string" ? value.slice(0, 120) : null;
};

const safeString = (value: unknown, pattern: RegExp, max = 120) =>
  typeof value === "string" && value.length <= max && pattern.test(value) ? value : null;

export function normalizeInstances(records: unknown[], region: string) {
  const states = new Set(["pending", "running", "shutting-down", "terminated", "stopping", "stopped"]);
  const output = new Map<string, {
    id: string; name: string | null; type: string | null; region: string; availabilityZone: string | null; state: string | null;
  }>();
  for (const raw of records.slice(0, PAGE_SIZE * MAX_PAGES)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = safeString(item.InstanceId, /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u, 19);
    if (!id) continue;
    const placement = item.Placement && typeof item.Placement === "object" ? item.Placement as Record<string, unknown> : {};
    const state = item.State && typeof item.State === "object" ? (item.State as Record<string, unknown>).Name : null;
    output.set(id, {
      id,
      name: nameTag(item.Tags),
      type: safeString(item.InstanceType, /^[a-z0-9-]{1,24}\.[a-z0-9-]{1,24}$/u, 50),
      region,
      availabilityZone: safeString(placement.AvailabilityZone, /^[a-z0-9-]{3,32}$/u),
      state: typeof state === "string" && states.has(state) ? state : null,
    });
  }
  return [...output.values()];
}

function recordsOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

function roleResource(roleArn: string) {
  return roleArn.match(/^arn:aws:iam::(\d{12}):role\/([A-Za-z0-9+=,.@_/-]{1,512})$/u);
}

export function createWorkspaceInventory(
  enabled: boolean,
  binding: AwsWorkspaceBinding | null,
  factory: ClientFactory = sdkClientFactory,
  deadlineMs = DEADLINE_MS,
  onVerified?: () => Promise<void>,
) {
  async function execute<T>(operation: (client: InventoryClients, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!enabled) throw new WorkspaceInventoryError("DISABLED");
    if (!binding) throw new WorkspaceInventoryError("NOT_CONFIGURED");
    if (binding.region !== INVENTORY_REGION) throw new WorkspaceInventoryError("INVALID_RESPONSE");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new WorkspaceInventoryError("TIMEOUT"));
        }, deadlineMs);
      });
      const operationPromise = (async () => {
        const client = await factory(binding, controller.signal);
        const identity = await client.identity(controller.signal);
        const configuredRole = roleResource(binding.roleArn);
        const arn = identity.Arn ?? "";
        const assumedArn = /^arn:aws:sts::(\d{12}):assumed-role\/(.+)\/[\w+=,.@-]{1,64}$/u.exec(arn);
        const assumedRolePath = assumedArn?.[2];
        const expectedRoleName = configuredRole?.[2]?.split("/").at(-1);
        const actualRoleName = assumedRolePath?.split("/").at(-1);
        if (
          !configuredRole ||
          identity.Account !== binding.accountId ||
          assumedArn?.[1] !== binding.accountId ||
          actualRoleName !== expectedRoleName
        ) throw new WorkspaceInventoryError("IDENTITY_MISMATCH");
        const result = await operation(client, controller.signal);
        controller.signal.throwIfAborted();
        await onVerified?.();
        return result;
      })();
      return await Promise.race([operationPromise, deadline]);
    } catch (error) {
      throw normalizeFailure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function listInstances() {
    return execute(async (client, signal) => {
      const rows: unknown[] = [];
      const seen = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const response = await client.instances(token, signal);
        for (const reservation of response.Reservations ?? []) {
          rows.push(...(reservation.Instances ?? []));
        }
        token = response.NextToken;
        if (!token) break;
        if (token.length > 8_192 || seen.has(token)) throw new WorkspaceInventoryError("INVALID_RESPONSE");
        seen.add(token);
      }
      return { items: normalizeInstances(rows, binding!.region), truncated: Boolean(token) };
    });
  }

  async function listNetworking() {
    return execute(async (client, signal) => {
      async function collect<T>(read: (token: string | undefined, signal: AbortSignal) => Promise<{ values?: T[] | undefined; token?: string | undefined }>) {
        const values: T[] = [];
        const seen = new Set<string>();
        let token: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const response = await read(token, signal);
          values.push(...(response.values ?? []));
          token = response.token;
          if (!token) break;
          if (token.length > 8_192 || seen.has(token)) throw new WorkspaceInventoryError("INVALID_RESPONSE");
          seen.add(token);
        }
        return { values, truncated: Boolean(token) };
      }
      const [vpcResponse, subnetResponse, groupResponse] = await Promise.all([
        collect<unknown>(async (token, abortSignal) => {
          const response = await client.vpcs(token, abortSignal);
          return { values: response.Vpcs, token: response.NextToken };
        }),
        collect<unknown>(async (token, abortSignal) => {
          const response = await client.subnets(token, abortSignal);
          return { values: response.Subnets, token: response.NextToken };
        }),
        collect<unknown>(async (token, abortSignal) => {
          const response = await client.securityGroups(token, abortSignal);
          return { values: response.SecurityGroups, token: response.NextToken };
        }),
      ]);
      const vpcs = recordsOf<Record<string, unknown>>(vpcResponse.values).slice(0, PAGE_SIZE * MAX_PAGES).flatMap(item => {
        const id = safeString(item.VpcId, /^vpc-[0-9a-f]{8,17}$/u, 21);
        return id ? [{ id, cidrBlock: safeString(item.CidrBlock, /^[0-9./]{1,18}$/u), state: safeString(item.State, /^(available|pending)$/u), isDefault: item.IsDefault === true, name: nameTag(item.Tags) }] : [];
      });
      const subnets = recordsOf<Record<string, unknown>>(subnetResponse.values).slice(0, PAGE_SIZE * MAX_PAGES).flatMap(item => {
        const id = safeString(item.SubnetId, /^subnet-[0-9a-f]{8,17}$/u, 24);
        return id ? [{ id, vpcId: safeString(item.VpcId, /^vpc-[0-9a-f]{8,17}$/u, 21), cidrBlock: safeString(item.CidrBlock, /^[0-9./]{1,18}$/u), availabilityZone: safeString(item.AvailabilityZone, /^[a-z0-9-]{3,32}$/u), availableIpAddressCount: typeof item.AvailableIpAddressCount === "number" ? item.AvailableIpAddressCount : null, name: nameTag(item.Tags) }] : [];
      });
      const securityGroups = recordsOf<Record<string, unknown>>(groupResponse.values).slice(0, PAGE_SIZE * MAX_PAGES).flatMap(item => {
        const id = safeString(item.GroupId, /^sg-[0-9a-f]{8,17}$/u, 21);
        return id ? [{ id, name: safeString(item.GroupName, /^[\w .:/()+=,@-]{1,255}$/u, 255), description: safeString(item.Description, /^[\w .:/()+=,@-]{0,255}$/u, 255), vpcId: safeString(item.VpcId, /^vpc-[0-9a-f]{8,17}$/u, 21) }] : [];
      });
      return { vpcs, subnets, securityGroups, truncated: vpcResponse.truncated || subnetResponse.truncated || groupResponse.truncated };
    });
  }

  async function listBuckets() {
    return execute(async (client, signal) => {
      const response = await client.buckets(signal);
      const buckets = recordsOf<Record<string, unknown>>(response.Buckets).slice(0, MAX_BUCKETS);
      const items = [];
      for (let offset = 0; offset < buckets.length; offset += 8) {
        signal.throwIfAborted();
        items.push(...await Promise.all(buckets.slice(offset, offset + 8).map(async bucket => {
            const name = safeString(bucket.Name, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u, 63);
            if (!name) return null;
            let region: string | null = null;
            try { region = await client.bucketRegion(name, signal); } catch { region = null; }
            const createdAt = bucket.CreationDate instanceof Date && !Number.isNaN(bucket.CreationDate.getTime())
              ? bucket.CreationDate.toISOString()
              : null;
            return { name, region, createdAt };
        })));
      }
      return { items: items.filter((item): item is NonNullable<typeof item> => item !== null), truncated: buckets.length >= MAX_BUCKETS || Boolean(response.ContinuationToken) };
    });
  }

  async function listAlarms() {
    return execute(async (client, signal) => {
      const records: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const response = await client.alarms(token, signal);
        records.push(...recordsOf<Record<string, unknown>>(response.MetricAlarms));
        token = response.NextToken;
        if (!token) break;
        if (token.length > 8_192 || seen.has(token)) throw new WorkspaceInventoryError("INVALID_RESPONSE");
        seen.add(token);
      }
      const items = records.slice(0, PAGE_SIZE * MAX_PAGES).flatMap(item => {
        const name = safeString(item.AlarmName, /^[A-Za-z0-9 _./:#-]{1,255}$/u, 255);
        if (!name) return [];
        const state = safeString(item.StateValue, /^(OK|ALARM|INSUFFICIENT_DATA)$/u);
        return [{
          name,
          state,
          description: safeString(item.AlarmDescription, /^[\s\S]{0,500}$/u, 500),
          metricName: safeString(item.MetricName, /^[A-Za-z0-9_.-]{1,255}$/u, 255),
          namespace: safeString(item.Namespace, /^[A-Za-z0-9_./-]{1,255}$/u, 255),
          updatedAt: item.StateUpdatedTimestamp instanceof Date && !Number.isNaN(item.StateUpdatedTimestamp.getTime())
            ? item.StateUpdatedTimestamp.toISOString()
            : null,
        }];
      });
      return { items, truncated: Boolean(token) };
    });
  }

  async function getMetrics(instanceIds: string[], hours = 24) {
    const selected = [...new Set(instanceIds.filter(id => /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u.test(id)))].slice(0, 8);
    const end = new Date();
    return execute((client, signal) => client.metrics(selected, new Date(end.getTime() - hours * 3_600_000), end, signal));
  }

  return { listInstances, listNetworking, listBuckets, listAlarms, getMetrics };
}
