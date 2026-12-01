import { useCallback, useEffect, useRef, useState } from 'react';
import { apiBase, authFetch, authJson, useAuthContext } from '@/auth';
import { formatDateTime, getErrorText, IvrPageHeader, IvrToast, useToast } from './admin';

type Toast = { kind: 'success' | 'danger'; text: string } | null;
type Recording = {
  recordingId: string;
  callSid: string;
  status: string;
  durationSeconds: number | null;
  fromNumber: string;
  startedCallAt: string | null;
  createdAt: string;
};

/**
 * Call recordings made with the caller's consent. Audio is fetched through
 * the backend with the staff token (never a public link); every play,
 * download and delete is audited.
 */
const RecordingsPage = () => {
  const { hasPermission } = useAuthContext();
  const [items, setItems] = useState<Recording[]>([]);
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState<{ id: string; url: string } | null>(null);
  const urlRef = useRef<string | null>(null);
  useToast(toast, () => setToast(null));

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setItems((await authJson<{ items: Recording[] }>('/api/recordings')).items);
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, [load]);

  const fetchAudio = async (recordingId: string, kind: 'audio' | 'download'): Promise<Blob> => {
    const response = await authFetch(`${apiBase()}/api/recordings/${recordingId}/${kind}`);
    if (!response.ok) throw new Error(`Recording not available (${response.status}).`);
    return response.blob();
  };

  const play = async (recordingId: string) => {
    try {
      const blob = await fetchAudio(recordingId, 'audio');
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = URL.createObjectURL(blob);
      setPlaying({ id: recordingId, url: urlRef.current });
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  };

  const download = async (recordingId: string) => {
    try {
      const blob = await fetchAudio(recordingId, 'download');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `call-recording-${recordingId}.mp3`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  };

  const remove = async (recordingId: string) => {
    if (!window.confirm('Delete this recording permanently? This cannot be undone.')) return;
    try {
      await authJson(`/api/recordings/${recordingId}`, { method: 'DELETE' });
      if (playing?.id === recordingId) setPlaying(null);
      setToast({ kind: 'success', text: 'Recording deleted.' });
      await load();
    } catch (error) {
      setToast({ kind: 'danger', text: getErrorText(error) });
    }
  };

  return (
    <div className="container-fluid grid gap-5">
      <IvrPageHeader
        title="Call Recordings"
        description="Only calls where the caller agreed to recording. Playback, downloads and deletions are logged."
        actions={
          <button className="btn btn-light" onClick={() => void load()} disabled={busy}>
            Reload
          </button>
        }
      />
      {playing && (
        <div className="card">
          <div className="card-body flex items-center gap-3">
            <audio controls autoPlay src={playing.url} className="w-full" />
            <button className="btn btn-sm btn-light" onClick={() => setPlaying(null)}>Close</button>
          </div>
        </div>
      )}
      <div className="card">
        <div className="card-table scrollable-x-auto">
          <table className="table align-middle text-sm">
            <thead>
              <tr>
                <th>Call</th>
                <th>Caller</th>
                <th>Length</th>
                <th>Status</th>
                <th className="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-center text-gray-600 py-6">{busy ? 'Loading…' : 'No recordings.'}</td>
                </tr>
              )}
              {items.map((item) => (
                <tr key={item.recordingId}>
                  <td>{formatDateTime(item.startedCallAt ?? item.createdAt)}</td>
                  <td className="font-mono text-xs">{item.fromNumber || '-'}</td>
                  <td>{item.durationSeconds != null ? `${Math.floor(item.durationSeconds / 60)}:${String(item.durationSeconds % 60).padStart(2, '0')}` : '-'}</td>
                  <td>{item.status}</td>
                  <td className="text-end">
                    <div className="flex justify-end gap-1.5">
                      <button className="btn btn-xs btn-light" disabled={item.status !== 'completed'} onClick={() => void play(item.recordingId)}>Play</button>
                      {hasPermission('recordings:download') && (
                        <button className="btn btn-xs btn-light" disabled={item.status !== 'completed'} onClick={() => void download(item.recordingId)}>Download</button>
                      )}
                      {hasPermission('recordings:delete') && (
                        <button className="btn btn-xs btn-danger btn-outline" onClick={() => void remove(item.recordingId)}>Delete</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <IvrToast toast={toast} />
    </div>
  );
};

export { RecordingsPage };
