// ==================================================
// Sealed-maintenance state observation
// ==================================================
//
// The worker role cannot read the protected admission
// and fence tables directly. Observation therefore uses
// catalog lookups plus narrowly scoped SELECTs that are
// granted by submission-database-fence.sql.
//
// States:
//   observed && sealed            -> maintenance (fail closed)
//   observed && !sealed           -> active (open or draining)
//   !observed / query failure     -> maintenance (fail closed)
//   missing admission table       -> legacy schema, always active
// ==================================================

export interface MaintenanceObservation {
  /** False when the database state could not be trusted. */
  observed: boolean;

  /** maintenance_admission.open, null when unavailable. */
  open: boolean | null;

  /** submission_fence.sealed; false when the fence is absent. */
  sealed: boolean;

  /** maintenance_admission.epoch as a decimal string. */
  epoch: string | null;

  /**
   * Set by the caller (never by the database observer)
   * when Redis definitively denies queue-key writes,
   * indicating the sealed ACL policy is active even if
   * the database fence is momentarily unsealed.
   */
  redisDenied?: boolean;
}

/** Minimal structural surface of the Prisma client used here. */
export interface MaintenanceQueryClient {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<unknown>;
}

interface CatalogRow {
  admission: boolean;
  fence: boolean;
}

interface AdmissionRow {
  open: boolean;
  epoch: string | number | bigint;
}

interface FenceRow {
  sealed: boolean;
}

function rows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export async function observeMaintenanceState(
  db: MaintenanceQueryClient,
): Promise<MaintenanceObservation> {
  const catalog = rows<CatalogRow>(
    await db.$queryRaw`
      SELECT
        to_regclass('public.maintenance_admission') IS NOT NULL AS admission,
        to_regclass('public.submission_fence') IS NOT NULL AS fence
    `,
  );

  if (catalog.length !== 1) {
    return { observed: false, open: null, sealed: true, epoch: null };
  }

  const { admission, fence } = catalog[0]!;

  // Databases that predate the maintenance admission
  // migration have no admission control to seal.
  if (!admission) {
    return { observed: true, open: null, sealed: false, epoch: null };
  }

  const admissionRows = rows<AdmissionRow>(
    await db.$queryRaw`
      SELECT open, epoch::text AS epoch
      FROM public.maintenance_admission
      WHERE singleton
    `,
  );

  if (admissionRows.length !== 1) {
    return { observed: false, open: null, sealed: true, epoch: null };
  }

  const record = admissionRows[0]!;

  let sealed = false;

  if (fence) {
    const fenceRows = rows<FenceRow>(
      await db.$queryRaw`
        SELECT sealed
        FROM public.submission_fence
        WHERE singleton
      `,
    );

    if (fenceRows.length !== 1) {
      return { observed: false, open: null, sealed: true, epoch: null };
    }

    sealed = fenceRows[0]!.sealed === true;
  }

  return {
    observed: true,
    open: record.open === true,
    sealed,
    epoch: String(record.epoch),
  };
}
