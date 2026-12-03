import { useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import { KeenIcon } from '@/components';
import { fetchDomains, fetchHospitalDoctors } from './api';
import { IvrPageHeader } from './admin';
import { useRealtimeIvr, type ToolResultEvent } from './useRealtimeIvr';
import type { DomainConfig, HospitalDoctor, TranscriptEntry } from './types';

const LAST_TESTED_DOMAIN_KEY = 'ivr:last_tested_domain_id';

/** Tools whose result is worth showing to the tester as a "what happened" card. */
const RESULT_TOOLS = new Set([
  'verify_patient',
  'register_patient',
  'book_appointment',
  'list_my_appointments',
  'send_appointment_sms',
  'cancel_appointment',
  'reschedule_appointment'
]);

const smsLabel = (status?: string) =>
  status === 'sent'
    ? 'SMS sent to the patient'
    : status === 'already_sent'
      ? 'SMS already sent during this call'
      : status === 'skipped'
        ? 'SMS not sent — Twilio is not configured yet'
        : status
          ? `SMS failed (${status})`
          : '';

function ResultCard({ event }: { event: ToolResultEvent }) {
  const { name, result } = event;

  if (name === 'book_appointment' && result.booked) {
    return (
      <div className="rounded-xl border border-success/30 bg-success/5 p-4 text-sm">
        <div className="font-semibold text-success">Appointment booked</div>
        <div className="mt-2 text-gray-800">
          {result.doctor} ({result.department}) · {result.date} at {result.time}
        </div>
        <div className="mt-1 text-gray-800">
          Reference <span className="font-mono font-semibold">{result.reference}</span>
        </div>
        <div className="mt-1 text-xs text-gray-600">{smsLabel(result.sms)}</div>
      </div>
    );
  }

  if (name === 'book_appointment' && result.already_booked) {
    const existing = result.existing || {};
    return (
      <div className="rounded-xl border border-warning/40 bg-warning/5 p-4 text-sm">
        <div className="font-semibold text-warning">Already booked — no duplicate created</div>
        <div className="mt-2 text-gray-800">
          {existing.doctor} ({existing.department}) · {existing.date} at {existing.time}
        </div>
        <div className="mt-1 text-gray-800">
          Reference <span className="font-mono font-semibold">{existing.reference}</span>
        </div>
        <div className="mt-1 text-xs text-gray-600">{smsLabel(result.sms)}</div>
      </div>
    );
  }

  if ((name === 'verify_patient' || name === 'register_patient') && result.verified) {
    const upcoming: any[] = result.upcoming_appointments || [];
    return (
      <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 text-sm">
        <div className="font-semibold text-primary">
          {name === 'register_patient' ? 'New patient registered' : 'Patient verified'}: {result.patient_name}
        </div>
        {upcoming.length > 0 && (
          <div className="mt-2 text-xs text-gray-700">
            Upcoming:{' '}
            {upcoming.map((item) => `${item.doctor} on ${item.date} ${item.time} (${item.reference})`).join('; ')}
          </div>
        )}
      </div>
    );
  }

  if (name === 'verify_patient' && result.verified === false) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-sm text-gray-800">
        Patient not verified{result.message ? ` — ${result.message}` : ''}
        {typeof result.attempts_left === 'number' ? ` (${result.attempts_left} attempts left)` : ''}
      </div>
    );
  }

  if (name === 'list_my_appointments' && Array.isArray(result.appointments)) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-sm text-gray-800">
        <div className="font-semibold">Appointments read out ({result.appointments.length})</div>
        {result.appointments.map((item: any) => (
          <div key={item.reference} className="mt-1 text-xs">
            {item.doctor} · {item.date} {item.time} · {item.reference}
          </div>
        ))}
      </div>
    );
  }

  if (name === 'send_appointment_sms' && result.ok) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-sm text-gray-800">
        Appointment {result.reference} details: {smsLabel(result.sms)}
      </div>
    );
  }

  if (name === 'cancel_appointment' && result.cancelled) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-sm text-gray-800">
        Appointment {result.reference} cancelled
      </div>
    );
  }

  if (name === 'reschedule_appointment' && result.rescheduled) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-sm text-gray-800">
        Appointment {result.reference} moved to {result.date} at {result.time}
      </div>
    );
  }

  if (result.ok === false && result.error) {
    return (
      <div className="rounded-xl border border-gray-200 bg-light p-4 text-xs text-gray-700">
        {name}: {result.error}
      </div>
    );
  }
  return null;
}

function ConversationLine({ entry }: { entry: TranscriptEntry }) {
  if (entry.role === 'event') {
    return <div className="my-2 text-center text-xs text-gray-500">{entry.text}</div>;
  }
  const isCaller = entry.role === 'caller';
  const text = entry.text || (isCaller ? 'Listening…' : '…');
  return (
    <div className={`my-2 flex ${isCaller ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[80%] rounded-2xl px-4 py-2.5 text-sm ${
          isCaller ? 'bg-primary text-white' : 'border border-gray-200 bg-white text-gray-900'
        }`}
      >
        <div className="mb-0.5 text-[11px] font-semibold uppercase opacity-70">
          {isCaller ? 'Caller' : 'IVR'}
          {entry.state === 'interrupted' && ' · interrupted'}
        </div>
        <div className={entry.state === 'live' && !entry.text ? 'italic opacity-70' : ''}>{text}</div>
      </div>
    </div>
  );
}

const DomainTestPage = () => {
  const { domainId } = useParams();
  const navigate = useNavigate();
  const { status, entries, toolResults, assistantSpeaking, testCode, start, stop, escalate, clearLogs } = useRealtimeIvr();
  const [domains, setDomains] = useState<DomainConfig[]>([]);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [doctors, setDoctors] = useState<HospitalDoctor[]>([]);
  const [doctorError, setDoctorError] = useState('');
  const conversationEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    fetchDomains()
      .then(setDomains)
      .catch((error) => setLoadError(`Failed to load domains: ${String(error)}`))
      .finally(() => setLoadedOnce(true));
  }, []);

  useEffect(() => {
    if (domainId) localStorage.setItem(LAST_TESTED_DOMAIN_KEY, domainId);
  }, [domainId]);

  // End the call when leaving the page.
  useEffect(() => () => stop(), [stop]);

  useEffect(() => {
    conversationEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [entries]);

  const selectedDomain = useMemo(
    () => domains.find((item) => item.domain_id === domainId) ?? null,
    [domainId, domains]
  );
  const isHospitalDomain = /hospital|clinic|health/i.test(
    `${selectedDomain?.domain_id ?? ''} ${selectedDomain?.industry ?? ''}`
  );

  useEffect(() => {
    if (!isHospitalDomain) return;
    fetchHospitalDoctors()
      .then((items) => {
        setDoctors(items);
        setDoctorError('');
      })
      .catch((error) => setDoctorError(`Could not load doctors: ${String(error)}`));
  }, [isHospitalDomain]);

  const doctorsByDepartment = useMemo(() => {
    const groups = new Map<string, HospitalDoctor[]>();
    doctors.forEach((doctor) => {
      const key = doctor.departmentName || 'Other';
      groups.set(key, [...(groups.get(key) || []), doctor]);
    });
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [doctors]);

  const results = useMemo(
    () => toolResults.filter((event) => RESULT_TOOLS.has(event.name)).slice(-4).reverse(),
    [toolResults]
  );

  const statusLabel = status === 'connected' ? 'Live' : status === 'connecting' ? 'Connecting' : 'Idle';
  const statusClass =
    status === 'connected'
      ? 'badge badge-success badge-outline'
      : status === 'connecting'
        ? 'badge badge-warning badge-outline'
        : 'badge badge-secondary badge-outline';
  const voiceState =
    status !== 'connected' ? '—' : assistantSpeaking ? 'IVR is speaking' : 'Listening to the caller';

  if (!domainId) {
    const remembered = localStorage.getItem(LAST_TESTED_DOMAIN_KEY);
    if (remembered) return <Navigate to={`/domains/${remembered}/test`} replace />;
    if (!loadedOnce) return <div className="text-sm text-gray-600">Loading IVR test...</div>;
    const fallback = domains[0]?.domain_id;
    if (fallback) return <Navigate to={`/domains/${fallback}/test`} replace />;
    return <Navigate to="/domains" replace />;
  }

  return (
    <div className="container-fluid grid gap-5 xl:grid-cols-[280px_1fr]">
      <div className="xl:col-span-2">
        <IvrPageHeader
          title="IVR Test"
          description={
            selectedDomain
              ? `Talk to the ${selectedDomain.display_name} voice assistant exactly as a caller would. It uses the same AI, tools and data as a real phone call.`
              : 'Pick a domain and start a test call.'
          }
          actions={<span className={statusClass}>{statusLabel}</span>}
        />
      </div>

      <div className="card border border-gray-200 shadow-none dark:border-coal-100">
        <div className="card-header border-b border-gray-200 dark:border-coal-100">
          <h3 className="card-title">Domain to test</h3>
        </div>
        <div className="card-body flex flex-col gap-3">
          <div className="text-xs text-gray-600">Each domain has its own greeting, languages and tools.</div>
          <div className="flex max-h-[420px] flex-col gap-2 overflow-auto pe-1">
            {domains.map((item) => (
              <button
                key={item.domain_id}
                onClick={() => navigate(`/domains/${item.domain_id}/test`)}
                disabled={status !== 'idle'}
                className={`btn !h-auto flex-col items-start !justify-start border !px-3 !py-3 ${
                  item.domain_id === domainId ? 'btn-primary' : 'btn-light border-gray-200 text-gray-800'
                }`}
              >
                <span className="font-semibold">{item.display_name}</span>
                <span className="text-xs opacity-80">{item.domain_id}</span>
              </button>
            ))}
          </div>
          {loadError && <div className="text-xs text-danger">{loadError}</div>}
          <button className="btn btn-light justify-center" onClick={() => navigate(`/domains/${domainId}/config`)}>
            <KeenIcon icon="setting-2" className="me-2" />
            Edit this domain
          </button>
        </div>
      </div>

      <div className="grid gap-5">
        <div className="card border border-gray-200 shadow-none dark:border-coal-100">
          <div className="card-body flex flex-col gap-4">
            {testCode && (
              <div className="rounded-xl border border-warning/40 bg-warning-light p-4 flex flex-wrap items-center gap-3">
                <span className="text-sm text-gray-800">
                  Test mode: verification code sent to {testCode.mobile} (no SMS/WhatsApp provider yet). Say it to the assistant:
                </span>
                <span className="font-mono text-2xl font-semibold tracking-[0.3em] text-gray-900">{testCode.code}</span>
              </div>
            )}
            <div className="grid gap-3 md:grid-cols-3">
              <div className="rounded-xl border border-gray-200 bg-light p-4">
                <div className="text-xs text-gray-600">Call</div>
                <div className="mt-1 font-semibold text-gray-900">{statusLabel}</div>
              </div>
              <div className="rounded-xl border border-gray-200 bg-light p-4">
                <div className="text-xs text-gray-600">Voice</div>
                <div className="mt-1 font-semibold text-gray-900">{voiceState}</div>
              </div>
              <div className="rounded-xl border border-gray-200 bg-light p-4">
                <div className="text-xs text-gray-600">Languages</div>
                <div className="mt-1 font-semibold text-gray-900">
                  {selectedDomain?.supported_languages || 'Any language'}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2.5">
              <button className="btn btn-primary" onClick={() => void start(domainId)} disabled={status !== 'idle'}>
                <KeenIcon icon="phone" className="me-2" />
                Start test call
              </button>
              <button
                className="btn btn-danger"
                onClick={() => escalate('Caller requested a human agent from the test page')}
                disabled={status !== 'connected'}
                title="Raise an escalation for this call; it appears in the Escalation Console"
              >
                <KeenIcon icon="user-tick" className="me-2" />
                Talk to a human
              </button>
              <button className="btn btn-warning" onClick={stop} disabled={status === 'idle'}>
                <KeenIcon icon="cross-circle" className="me-2" />
                End call
              </button>
              <button className="btn btn-light" onClick={clearLogs}>
                <KeenIcon icon="eraser" className="me-2" />
                Clear
              </button>
            </div>
            <div className="text-xs text-gray-600">
              Speak naturally in any supported language. You can interrupt the IVR while it is talking — it stops and
              answers what you said. Use headphones so the IVR does not hear its own voice from the speakers.
            </div>
          </div>
        </div>

        <div className={`grid gap-5 ${isHospitalDomain ? 'xl:grid-cols-[1fr_340px]' : ''}`}>
          <div className="card border border-gray-200 shadow-none dark:border-coal-100">
            <div className="card-header border-b border-gray-200 dark:border-coal-100">
              <div>
                <h3 className="card-title">Conversation</h3>
                <div className="mt-1 text-xs text-gray-600">
                  What the caller said (as transcribed by the AI) and what the IVR replied. Grey lines show what the
                  IVR is doing in the hospital system.
                </div>
              </div>
            </div>
            <div className="card-body">
              <div className="h-[520px] overflow-auto rounded-xl bg-gray-50 p-4 dark:bg-coal-500">
                {entries.length === 0 ? (
                  <div className="text-sm text-gray-500">Start a test call and say hello.</div>
                ) : (
                  entries.map((entry) => <ConversationLine key={entry.id} entry={entry} />)
                )}
                <div ref={conversationEndRef} />
              </div>
            </div>
          </div>

          {isHospitalDomain && (
            <div className="grid content-start gap-5">
              <div className="card border border-gray-200 shadow-none dark:border-coal-100">
                <div className="card-header border-b border-gray-200 dark:border-coal-100">
                  <div>
                    <h3 className="card-title">What happened</h3>
                    <div className="mt-1 text-xs text-gray-600">
                      Bookings, verifications and duplicates handled during this call.
                    </div>
                  </div>
                </div>
                <div className="card-body grid gap-3">
                  {results.length === 0 ? (
                    <div className="text-sm text-gray-500">Nothing yet.</div>
                  ) : (
                    results.map((event) => <ResultCard key={event.id} event={event} />)
                  )}
                </div>
              </div>

              <div className="card border border-gray-200 shadow-none dark:border-coal-100">
                <div className="card-header border-b border-gray-200 dark:border-coal-100">
                  <div>
                    <h3 className="card-title">Doctors the IVR knows</h3>
                    <div className="mt-1 text-xs text-gray-600">
                      The IVR can only offer these doctors. Manage them in Hospital Workspace.
                    </div>
                  </div>
                </div>
                <div className="card-body max-h-[420px] overflow-auto">
                  {doctorError && <div className="text-xs text-danger">{doctorError}</div>}
                  {!doctorError && doctorsByDepartment.length === 0 && (
                    <div className="text-sm text-gray-500">No doctors yet.</div>
                  )}
                  {doctorsByDepartment.map(([department, items]) => (
                    <div key={department} className="mb-3">
                      <div className="text-xs font-semibold uppercase text-gray-600">{department}</div>
                      {items.map((doctor) => (
                        <div key={doctor.doctorId} className="mt-1 text-sm text-gray-900">
                          {doctor.doctorName}
                          {doctor.specialization && doctor.specialization !== department && (
                            <span className="text-xs text-gray-500"> · {doctor.specialization}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export { DomainTestPage, LAST_TESTED_DOMAIN_KEY };
