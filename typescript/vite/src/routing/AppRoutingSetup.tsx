import { ReactElement } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import {
  AgentsPage,
  ConversationsPage,
  DomainConfigPage,
  DomainDetailPage,
  DomainsPage,
  DomainTestPage,
  EscalationsPage,
  IntentsRulesPage,
  IvrEntryPage,
  N8nDomainBuilderPage,
  OverviewPage,
  PromptsToolsPage,
  HospitalWorkspacePage,
  BankingWorkspacePage,
  IntegrationsPage,
  IvrFlowsPage,
  IvrFlowDetailPage,
  ApiEndpointsPage,
  IvrSimulatorPage,
  IvrSessionsPage,
  EscalationConsolePage,
  TelephonyPage
} from '@/pages/ivr';
import { UsersPage } from '@/pages/ivr/UsersPage';
import { AccountPage } from '@/pages/ivr/AccountPage';
import { AuditLogPage } from '@/pages/ivr/AuditLogPage';
import { DataProtectionPage } from '@/pages/ivr/DataProtectionPage';
import { RecordingsPage } from '@/pages/ivr/RecordingsPage';
import { NotificationsPage } from '@/pages/ivr/NotificationsPage';
import { N8N_IVR_BUILDER_ENABLED, N8N_IVR_BUILDER_PATH } from '@/config/ivr-builder.config';

import { AuthPage, RequireAuth, RequirePermission, useAuthContext } from '@/auth';
import { Demo1Layout } from '@/layouts/demo1';
import { ErrorsRouting } from '@/errors';

/** Wraps a page in a permission check (the backend enforces the same rules). */
const guard = (permissions: string[], element: JSX.Element) => (
  <RequirePermission permissions={permissions}>{element}</RequirePermission>
);

/** IVR configuration landing for admins; everyone else starts on the overview. */
const Home = () => {
  const { hasPermission } = useAuthContext();
  return hasPermission('ivr_config:read') ? <IvrEntryPage /> : <Navigate to="/ivr/overview" replace />;
};

const AppRoutingSetup = (): ReactElement => {
  return (
    <Routes>
      <Route element={<RequireAuth />}>
        <Route path="/" element={<Home />} />
        <Route element={<Demo1Layout />}>
          <Route path="/account" element={<AccountPage />} />
          <Route path="/ivr/overview" element={guard(['dashboard:read'], <OverviewPage />)} />
          <Route path="/domains" element={guard(['ivr_config:read'], <DomainsPage />)} />
          <Route path="/domains/new" element={guard(['domains:manage'], <DomainConfigPage />)} />
          <Route path="/domains/:domainId" element={guard(['ivr_config:read'], <DomainDetailPage />)} />
          <Route path="/domains/:domainId/config" element={guard(['ivr_config:read'], <DomainConfigPage />)} />
          <Route path="/domains/:domainId/test" element={guard(['ivr_test:use'], <DomainTestPage />)} />
          <Route path="/ivr/intents-rules" element={guard(['ivr_config:read'], <IntentsRulesPage />)} />
          <Route path="/ivr/conversations" element={guard(['conversations:read'], <ConversationsPage />)} />
          <Route path="/ivr/escalations" element={guard(['escalations:read'], <EscalationsPage />)} />
          <Route path="/ivr/escalation-console" element={guard(['escalations:read'], <EscalationConsolePage />)} />
          <Route path="/ivr/telephony" element={guard(['telephony:read'], <TelephonyPage />)} />
          <Route path="/ivr/agents" element={guard(['agents:read'], <AgentsPage />)} />
          <Route path="/ivr/prompts-tools" element={guard(['ivr_config:read'], <PromptsToolsPage />)} />
          <Route path="/ivr/hospital" element={guard(['doctors:read'], <HospitalWorkspacePage />)} />
          <Route path="/ivr/banking" element={guard(['bank_customers:read'], <BankingWorkspacePage />)} />
          <Route path="/ivr/integrations" element={guard(['integrations:manage'], <IntegrationsPage />)} />
          <Route path="/ivr/users" element={guard(['users:read'], <UsersPage />)} />
          <Route path="/ivr/audit-log" element={guard(['audit:read'], <AuditLogPage />)} />
          <Route path="/ivr/recordings" element={guard(['recordings:read'], <RecordingsPage />)} />
          <Route path="/ivr/notifications" element={guard(['notifications:read'], <NotificationsPage />)} />
          <Route path="/ivr/data-protection" element={guard(['data_protection:manage'], <DataProtectionPage />)} />
          {N8N_IVR_BUILDER_ENABLED && (
            <Route path={N8N_IVR_BUILDER_PATH} element={guard(['ivr_config:write'], <N8nDomainBuilderPage />)} />
          )}
          <Route path="/ivr/test" element={guard(['ivr_test:use'], <DomainTestPage />)} />
          <Route path="/ivr/studio" element={<Navigate to="/domains" replace />} />
          <Route path="/ivr/flows" element={guard(['flows:read'], <IvrFlowsPage />)} />
          <Route path="/ivr/flows/:flowId" element={guard(['flows:read'], <IvrFlowDetailPage />)} />
          <Route path="/ivr/api-endpoints" element={guard(['flows:read'], <ApiEndpointsPage />)} />
          <Route path="/ivr/simulator" element={guard(['ivr_test:use'], <IvrSimulatorPage />)} />
          <Route path="/ivr/sessions" element={guard(['ivr_test:use'], <IvrSessionsPage />)} />
        </Route>
      </Route>
      <Route path="error/*" element={<ErrorsRouting />} />
      <Route path="auth/*" element={<AuthPage />} />
      <Route path="*" element={<Navigate to="/error/404" />} />
    </Routes>
  );
};

export { AppRoutingSetup };
