import { buildDriftView, buildQuarantineView } from '@/_admin-panel/platform/drift';
import {
  ChangeIntelligenceSection,
  DriftQuarantinePanel,
  DriftReportView,
} from '@/_admin-panel/platform/ui';
import { getPlatformRole, hasPlatformPermission } from '@/_admin-panel/platform/auth';
import { requireAdmin } from '@/lib/admin';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Drift - Developer Platform - Admin',
  robots: { index: false, follow: false },
};

/**
 * Thin shim. The scan and its projection live in
 * `_admin-panel/platform/drift`; the view lives in `_admin-panel/platform/ui`.
 *
 * The scan runs here, on the server, once per render, so a reload is a rescan.
 * The scanner memoises its module graph and source facts per process, which is
 * what keeps a reload from reparsing ~670 files for nothing — but each entry is
 * keyed to a fingerprint of the source tree (`readSourceTree`), recomputed on
 * every lookup. A file created, edited, deleted or renamed since the last scan
 * changes that fingerprint and the entry is rebuilt, so a reload reflects the
 * repository as it is now rather than as it was when this server started.
 *
 * Item 19's panel is a client component, passed in as a slot. Its own requests
 * re-run the scan server-side before they touch anything, so what it acts on is
 * never what this render happened to see.
 */
export default async function AdminPlatformDriftPage() {
  const admin = await requireAdmin();
  const role = await getPlatformRole(admin.adminId);
  const mayMaintain = role !== null && hasPlatformPermission(role, 'drift:quarantine');

  return (
    <DriftReportView
      view={buildDriftView()}
      changePanel={<ChangeIntelligenceSection />}
      quarantinePanel={
        <DriftQuarantinePanel
          view={(() => {
            const view = buildQuarantineView();
            // Item 28: maintainer only. A runner sees the findings and the
            // audit trail and no destructive controls; the three routes
            // refuse them anyway.
            return mayMaintain
              ? view
              : {
                  ...view,
                  canAct: false,
                  gateReason: `Quarantine, restore and delete are maintainer-only. Your Platform role is ${role ?? 'unavailable'}.`,
                };
          })()}
        />
      }
    />
  );
}
