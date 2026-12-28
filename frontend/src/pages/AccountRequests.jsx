import Icon from '../components/Icon';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../services/api';
import AccountRequestChatModal from '../components/AccountRequestChatModal';
import usePdfViewer from '../hooks/usePdfViewer';
import PdfViewerModal from '../components/PdfViewerModal';
import styles from './AccountRequests.module.css';

const TYPE_CONFIG = {
  gmail:        { label: 'Gmail',          icon: '🔐' },
  platform:     { label: 'Plataforma',     icon: '🌐' },
  platform_erp: { label: 'Plataforma ERP', icon: '🏭' },
  licencia:     { label: 'Licencia',       icon: '✨' },
};

const STATUS_CONFIG = {
  pendiente: { label: 'Pendiente', color: 'var(--c-amber)', bg: 'var(--tint-amber)' },
  aprobada:  { label: 'Aprobada',  color: 'var(--c-green)', bg: 'var(--tint-green)' },
  // Pedido explícito del usuario (2026-08-03): al aprobar Gmail/Plataformas/
  // ERP, ya no se salta directo a "Aprobada" — queda aquí mientras se
  // coordina con el empleado (ej. pedirle su AnyDesk), con un chat propio
  // (ver AccountRequestChatModal.jsx). Ver PUT /:id/approve en el backend.
  esperando_activacion: { label: 'Esperando activación', color: 'var(--c-blue)', bg: 'var(--tint-blue)' },
  rechazada: { label: 'Rechazada', color: 'var(--c-red)', bg: 'var(--tint-red)' },
};

function ApproveModal({ request, onClose, onDone }) {
  const [employees, setEmployees] = useState([]);
  const [empSearch, setEmpSearch] = useState(request.employeeName || '');
  const [selectedEmp, setSelectedEmp] = useState(null);
  const [platform, setPlatform] = useState(request.platform || '');
  const [username, setUsername] = useState(request.username || '');
  const [notes, setNotes] = useState(request.reason || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [resultPassword, setResultPassword] = useState(null);
  const [addToCatalog, setAddToCatalog] = useState(true);

  useEffect(() => {
    api.get('/employees').then(({ data }) => setEmployees(data.filter((e) => e.active)));
  }, []);

  const filteredEmps = empSearch.trim() === '' ? [] : employees.filter((e) => {
    const q = empSearch.toLowerCase();
    return e.employeeId.toLowerCase().includes(q)
      || e.name.toLowerCase().includes(q)
      || e.phone?.toLowerCase().includes(q);
  }).slice(0, 8);

  const isGmail = request.requestType === 'gmail';
  const isErp = request.requestType === 'platform_erp';
  // Licencia (Claude/ChatGPT): aprobar no crea cuenta en el sistema — la
  // invitación se manda desde la consola de cada producto.
  const isLicense = request.requestType === 'licencia';

  const handleApprove = async () => {
    if (!selectedEmp) { setError('Selecciona el empleado real al que corresponde esta solicitud.'); return; }
    if (!isGmail && !isLicense && !platform.trim()) { setError('Indica la plataforma.'); return; }
    setSaving(true);
    setError('');
    try {
      const payload = isGmail
        ? { employeeId: selectedEmp._id, email: username, notes }
        : isLicense
        ? { employeeId: selectedEmp._id, username, notes }
        : { employeeId: selectedEmp._id, platform, username, notes, ...(isErp ? { addToCatalog } : {}) };
      const { data } = await api.put(`/account-requests/${request._id}/approve`, payload);
      if (isLicense) { onDone(); return; }
      setResultPassword(data.password);
    } catch (err) {
      setError(err.response?.data?.message || 'Error al aprobar la solicitud');
    } finally {
      setSaving(false);
    }
  };

  if (resultPassword) {
    return (
      <div className={styles.overlay} onClick={onDone}>
        <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
          <div className={styles.modalHeader}>
            <h2 className={styles.modalTitle}><Icon e="✅" /> Cuenta creada</h2>
            <button aria-label="Cerrar" className={styles.closeBtn} onClick={onDone}><Icon e="✕" /></button>
          </div>
          <div className={styles.modalBody}>
            <p className={styles.modalHint}>Contraseña generada — cópiala y compártela ahora, no se puede volver a ver aquí después.</p>
            <div className={styles.passwordBox}>{resultPassword}</div>
            <div className={styles.modalActions}>
              <button className={styles.btnPrimary} onClick={onDone}>Listo</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <span className={styles.modalIcon}><Icon e={TYPE_CONFIG[request.requestType].icon} /></span>
          <h2 className={styles.modalTitle}>Aprobar solicitud</h2>
          <button aria-label="Cerrar" className={styles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>
        <div className={styles.modalBody}>
          {error && <p className={styles.formError}>{error}</p>}

          <div className={styles.field}>
            <label>Empleado real (busca y confirma quién es)</label>
            {selectedEmp ? (
              <div className={styles.empSelected}>
                <div>
                  <p className={styles.empSelName}>{selectedEmp.name}</p>
                  <p className={styles.empSelSub}>{selectedEmp.employeeId}{selectedEmp.department && ` · ${selectedEmp.department}`}</p>
                </div>
                <button type="button" className={styles.btnChange} onClick={() => { setSelectedEmp(null); setEmpSearch(''); }}>Cambiar</button>
              </div>
            ) : (
              <>
                <input
                  className={styles.input}
                  value={empSearch}
                  onChange={(e) => setEmpSearch(e.target.value)}
                  placeholder="Nombre, número de empleado o teléfono..."
                  autoFocus
                />
                {empSearch && (
                  <div className={styles.empDropdown}>
                    {filteredEmps.length === 0 ? (
                      <p className={styles.empEmpty}>Sin resultados</p>
                    ) : filteredEmps.map((emp) => (
                      <button key={emp._id} type="button" className={styles.empOption} onClick={() => { setSelectedEmp(emp); setEmpSearch(''); }}>
                        <p className={styles.empName}>{emp.name}</p>
                        <p className={styles.empSub}><strong>{emp.employeeId}</strong>{emp.office && ` · ${emp.office}`}</p>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          {isLicense && (
            <p className={styles.modalHint}>
              Licencia: <strong>{(request.licenses || []).join(', ')}</strong>. Al aprobar no se crea ninguna cuenta aquí —
              manda la invitación desde la consola de cada producto y coordina con el empleado por el chat.
            </p>
          )}

          {!isGmail && !isLicense && (
            <div className={styles.field}>
              <label>Plataforma</label>
              <input className={styles.input} value={platform} onChange={(e) => setPlatform(e.target.value)} placeholder="Amazon, SAP, Microsoft 365..." />
            </div>
          )}

          {isErp && platform.trim() && (
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', fontSize: '0.82rem', color: 'var(--text-2)' }}>
              <input type="checkbox" checked={addToCatalog} onChange={(e) => setAddToCatalog(e.target.checked)} style={{ marginTop: '0.2rem' }} />
              Agregar "{platform}" al catálogo de sistemas ERP, para que la próxima vez ya salga en la lista
            </label>
          )}

          <div className={styles.field}>
            <label>{isGmail ? 'Correo (déjalo en blanco para autogenerar)' : isLicense ? 'Correo al que se manda la invitación' : 'Correo o usuario de la cuenta'}</label>
            <input className={styles.input} value={username} onChange={(e) => setUsername(e.target.value)} placeholder={isGmail ? 'nombre.apellido@gmail.com' : 'correo o usuario'} />
          </div>

          <div className={styles.field}>
            <label>Notas (opcional)</label>
            <input className={styles.input} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Motivo de la solicitud..." />
          </div>

          <div className={styles.modalActions}>
            <button type="button" className={styles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="button" className={styles.btnPrimary} onClick={handleApprove} disabled={saving}>
              {saving ? 'Guardando...' : isLicense ? 'Aprobar licencia' : 'Aprobar y crear cuenta'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Formato para firma de autorización (2026-12-28, pedido explícito del
// usuario): mismo PDF de la solicitud pero con recuadros de firma
// Solicitante / Jefe directo / Sistemas, y un anexo opcional (texto y/o una
// captura — se puede pegar con Ctrl+V). Ni el PDF ni el anexo se guardan:
// se arman al vuelo en POST /account-requests/:id/formato.
function FormatoFirmaModal({ request, onClose, onPdf }) {
  const [text, setText] = useState('');
  const [image, setImage] = useState(null);
  const [preview, setPreview] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const pickImage = (file) => {
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { setError('La captura debe ser JPG, PNG o WEBP'); return; }
    if (file.size > 10 * 1024 * 1024) { setError('La captura pesa más de 10 MB'); return; }
    setError('');
    setImage(file);
    setPreview(URL.createObjectURL(file));
  };
  const clearImage = () => { setImage(null); setPreview(''); };

  const handlePaste = (e) => {
    const item = [...(e.clipboardData?.items || [])].find((it) => it.type.startsWith('image/'));
    if (item) { e.preventDefault(); pickImage(item.getAsFile()); }
  };

  const generate = async () => {
    setSaving(true);
    setError('');
    try {
      const fd = new FormData();
      if (text.trim()) fd.append('text', text.trim());
      if (image) fd.append('image', image, image.name || 'captura.png');
      const resp = await api.post(`/account-requests/${request._id}/formato`, fd, { responseType: 'blob' });
      onPdf(new Blob([resp.data], { type: 'application/pdf' }), `${(request.fileName || 'solicitud').replace(/\.pdf$/i, '')}_firma`);
      onClose();
    } catch (err) {
      let msg = 'No se pudo generar el formato';
      try { msg = JSON.parse(await err.response.data.text()).message || msg; } catch (_) {}
      setError(msg);
      setSaving(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} onPaste={handlePaste}>
        <div className={styles.modalHeader}>
          <h2 className={styles.modalTitle}>Formato para firma</h2>
          <button aria-label="Cerrar" className={styles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.modalHint}>Solicitud de <strong>{request.employeeName}</strong>. El PDF lleva firmas de Solicitante, Jefe directo y Sistemas. Si agregas texto o una captura, salen en una hoja de anexo al final. No se guarda nada.</p>
          <div className={styles.field}>
            <label>Texto del anexo (opcional)</label>
            <textarea className={styles.input} rows={4} value={text} maxLength={5000} onChange={(e) => setText(e.target.value)} placeholder="Ej. El jefe directo autorizó por correo el 27/12..." />
          </div>
          <div className={styles.field}>
            <label>Captura (opcional)</label>
            {preview ? (
              <div>
                <img src={preview} alt="Captura adjunta" style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 8, border: '1px solid var(--border)' }} />
                <div><button type="button" className={styles.btnCancel} style={{ marginTop: 6 }} onClick={clearImage}>Quitar captura</button></div>
              </div>
            ) : (
              <>
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => pickImage(e.target.files?.[0])} />
                <p className={styles.modalHint}>O pega una captura con Ctrl+V mientras esta ventana está abierta.</p>
              </>
            )}
          </div>
          {error && <p className={styles.formError}>{error}</p>}
          <div className={styles.modalActions}>
            <button type="button" className={styles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="button" className={styles.btnPrimary} onClick={generate} disabled={saving}>
              {saving ? 'Generando...' : 'Generar PDF'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RejectModal({ request, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const handleReject = async () => {
    setSaving(true);
    try {
      await api.put(`/account-requests/${request._id}/reject`, { reason });
      onDone();
    } catch (err) {
      alert(err.response?.data?.message || 'Error al rechazar la solicitud');
      setSaving(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <h2 className={styles.modalTitle}>Rechazar solicitud</h2>
          <button aria-label="Cerrar" className={styles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.modalHint}>Solicitud de <strong>{request.employeeName}</strong> — esta acción no crea ninguna cuenta.</p>
          <div className={styles.field}>
            <label>Motivo (opcional)</label>
            <input className={styles.input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej. datos incompletos, duplicada..." />
          </div>
          <div className={styles.modalActions}>
            <button type="button" className={styles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="button" className={styles.btnDanger} onClick={handleReject} disabled={saving}>
              {saving ? 'Rechazando...' : 'Sí, rechazar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Reasignar a Ticket (2026-08-18, pedido explícito del usuario — 3ra vez
// que pasa): un empleado a veces reporta un problema real de soporte (ej.
// "necesito la contraseña de mi Gmail") pero elige mal el flujo y termina
// aquí como Solicitud de Cuenta. Mismo molde que RejectModal de arriba —
// motivo opcional + confirmar.
function RedirectToTicketModal({ request, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleRedirect = async () => {
    setSaving(true);
    setError('');
    try {
      const { data } = await api.put(`/account-requests/${request._id}/redirect-to-ticket`, { reason });
      onDone(data);
    } catch (err) {
      setError(err.response?.data?.message || 'No se pudo redirigir a ticket');
      setSaving(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <h2 className={styles.modalTitle}><Icon e="🔁" /> Reasignar a ticket</h2>
          <button aria-label="Cerrar" className={styles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>
        <div className={styles.modalBody}>
          {error && <p className={styles.formError}>{error}</p>}
          <p className={styles.modalHint}>
            Se crea un Ticket normal (Cuenta/Acceso) con el motivo de <strong>{request.employeeName}</strong> — esta
            solicitud de cuenta se queda tal cual, solo se oculta de aquí en adelante Aprobar/Rechazar/Eliminar.
          </p>
          <div className={styles.field}>
            <label>Motivo (opcional)</label>
            <input className={styles.input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej. no es una alta de cuenta, es un problema de acceso real" />
          </div>
          <div className={styles.modalActions}>
            <button type="button" className={styles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="button" className={styles.btnPrimary} onClick={handleRedirect} disabled={saving}>
              {saving ? 'Redirigiendo...' : 'Sí, reasignar a ticket'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// `types` separa qué tipos de cuenta se muestran en esta página — así ERP
// vive aparte (AccountRequestsErp) en vez de mezclarse con Gmail/Plataformas,
// igual que ya está separada la administración de esas cuentas.
export default function AccountRequests({
  types = ['gmail', 'platform', 'licencia'],
  pageTitle = 'Solicitudes de Cuentas',
  pageSubtitle = 'Altas pedidas desde el formulario de la empresa — revisa y aprueba antes de crear cada cuenta.',
}) {
  // Leído dentro del componente (no a nivel de módulo) para que sea el
  // permiso vigente en cada visita — si se lee una sola vez al cargar el
  // bundle, se queda pegado a como estaba localStorage antes de iniciar
  // sesión (todo en {}), y ningún botón de Aprobar/Rechazar/PDF aparece
  // hasta refrescar la página a fuerzas.
  const currentUser = JSON.parse(localStorage.getItem('user') || '{}');
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState('pendiente');
  const [approveTarget, setApproveTarget] = useState(null);
  const [rejectTarget, setRejectTarget] = useState(null);
  const [redirectTarget, setRedirectTarget] = useState(null);
  const [chatTarget, setChatTarget] = useState(null);
  const [formatoTarget, setFormatoTarget] = useState(null);
  const [downloadingId, setDownloadingId] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [highlightId, setHighlightId] = useState(null);
  const { pdf, showPdf, closePdf } = usePdfViewer();

  const downloadPdf = async (r) => {
    setDownloadingId(r._id);
    try {
      const resp = await api.get(`/account-requests/${r._id}/pdf`, { responseType: 'blob' });
      const blob = new Blob([resp.data], { type: 'application/pdf' });
      showPdf(blob, r.fileName || 'solicitud');
    } catch (err) {
      alert(err.response?.data?.message || 'No se pudo descargar el PDF de la solicitud');
    } finally {
      setDownloadingId(null);
    }
  };

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    const params = { type: types.join(',') };
    if (filterStatus) params.status = filterStatus;
    const { data } = await api.get('/account-requests', { params });
    setRequests(data);
    if (!silent) setLoading(false);

    // ?request=<id> (viene de la campanita de notificaciones, ver
    // components/NotificationBell.jsx) — esta página no tiene un modal de
    // "solo ver" (solo Aprobar/Rechazar), así que en vez de forzar uno se
    // resalta la fila exacta y se hace scroll hasta ella.
    const requestId = searchParams.get('request');
    if (requestId) {
      if (data.some((r) => r._id === requestId)) {
        setHighlightId(requestId);
        setTimeout(() => document.getElementById(`req-${requestId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 100);
        setTimeout(() => setHighlightId(null), 4000);
      }
      searchParams.delete('request');
      setSearchParams(searchParams, { replace: true });
    }
  };

  const handleDelete = async (r) => {
    if (!confirm(`¿Eliminar la solicitud de "${r.employeeName}"? Esta acción no se puede deshacer.`)) return;
    try {
      await api.delete(`/account-requests/${r._id}`);
      load();
    } catch (err) {
      alert(err.response?.data?.message || 'No se pudo eliminar la solicitud');
    }
  };

  useEffect(() => { load(); }, [filterStatus]);

  // Auto-refresco de fondo (2026-08-05, pedido explícito del usuario: "ni
  // las solicitudes... es en tiempo real, siempre tengo que darle Ctrl+R")
  // — mismo patrón ya usado en TicketsLayout.jsx/BiLayout.jsx. Silencioso
  // (no toca `loading`), para que una solicitud nueva o un cambio de
  // estatus aparezca solo, sin recargar la página a mano.
  useEffect(() => {
    const interval = setInterval(() => load(true), 8000);
    return () => clearInterval(interval);
  }, [filterStatus]);

  const canManage = (requestType) => {
    if (requestType === 'gmail' || requestType === 'licencia') return !!currentUser.canManageGmailAccounts;
    if (requestType === 'platform') return !!currentUser.canManagePlatformAccounts;
    return !!currentUser.canManagePlatformAccountsErp;
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.title}>{pageTitle}</h1>
          <p className={styles.subtitle}>{pageSubtitle}</p>
        </div>
      </div>

      <div className={styles.tabs}>
        {['pendiente', 'esperando_activacion', 'aprobada', 'rechazada', ''].map((st) => (
          <button
            key={st || 'todas'}
            className={`${styles.tab} ${filterStatus === st ? styles.tabActive : ''}`}
            onClick={() => setFilterStatus(st)}
          >
            {st ? STATUS_CONFIG[st].label : 'Todas'}
          </button>
        ))}
      </div>

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Tipo</th>
              <th>Solicitado para</th>
              <th>Plataforma / cuenta</th>
              <th>Motivo</th>
              <th>Solicitado por</th>
              <th>Fecha</th>
              <th>Estado</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={8} className={styles.empty}>Cargando...</td></tr>}
            {!loading && requests.length === 0 && (
              <tr><td colSpan={8} className={styles.empty}>Sin solicitudes</td></tr>
            )}
            {requests.map((r) => {
              const tc = TYPE_CONFIG[r.requestType];
              const sc = STATUS_CONFIG[r.status];
              return (
                <tr key={r._id} id={`req-${r._id}`} className={r._id === highlightId ? styles.rowHighlight : undefined}>
                  <td><span className={styles.typeCell}><Icon e={tc.icon} /> {tc.label}</span></td>
                  <td className={styles.nameCell}>
                    {r.employeeName}
                    {r.employeeIdNum && <span className={styles.muted}> ({r.employeeIdNum})</span>}
                    {r.matchedEmployee && <div className={styles.matchedTag}>→ {r.matchedEmployee.name}</div>}
                  </td>
                  <td>{r.platform || '—'}{r.username && ` · ${r.username}`}</td>
                  <td className={styles.reasonCell}>{r.reason || '—'}</td>
                  <td>{r.requestedByEmail || '—'}</td>
                  <td className={styles.date}>{new Date(r.createdAt).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                  <td>
                    <span className={styles.statusBadge} style={{ color: sc.color, background: sc.bg }}>{sc.label}</span>
                  </td>
                  <td>
                    <div className={styles.actions}>
                      {r.fileName && canManage(r.requestType) && (
                        <button className={styles.btnView} onClick={() => downloadPdf(r)} disabled={downloadingId === r._id}>
                          {downloadingId === r._id ? '...' : <><Icon e="⬇" /> PDF</>}
                        </button>
                      )}
                      {canManage(r.requestType) && (
                        <button className={styles.btnView} onClick={() => setFormatoTarget(r)}>
                          <Icon e="📝" /> Para firma
                        </button>
                      )}
                      {r.redirectedToTicketFolio ? (
                        <span className={styles.muted}><Icon e="🟡" /> Redirigida a Ticket {r.redirectedToTicketFolio}</span>
                      ) : r.status === 'pendiente' && canManage(r.requestType) ? (
                        <>
                          <button className={styles.btnApprove} onClick={() => setApproveTarget(r)}>Aprobar</button>
                          <button className={styles.btnReject} onClick={() => setRejectTarget(r)}>Rechazar</button>
                          <button className={styles.btnView} onClick={() => setRedirectTarget(r)}><Icon e="🔁" /> Reasignar a ticket</button>
                        </>
                      ) : r.status === 'esperando_activacion' && canManage(r.requestType) ? (
                        <button className={styles.btnApprove} onClick={() => setChatTarget(r)}>
                          <Icon e="💬" /> Chat{r.messages?.length ? ` (${r.messages.length})` : ''}
                        </button>
                      ) : (
                        <span className={styles.muted}>{r.reviewedByName || '—'}</span>
                      )}
                      {/* Eliminar es exclusivo de Administrador — pedido
                          explícito del usuario (2026-08-04). */}
                      {currentUser.role === 'admin' && canManage(r.requestType) && (
                        <button className={styles.btnReject} onClick={() => handleDelete(r)}>Eliminar</button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {approveTarget && (
        <ApproveModal
          request={approveTarget}
          onClose={() => setApproveTarget(null)}
          onDone={() => { setApproveTarget(null); load(); }}
        />
      )}
      {rejectTarget && (
        <RejectModal
          request={rejectTarget}
          onClose={() => setRejectTarget(null)}
          onDone={() => { setRejectTarget(null); load(); }}
        />
      )}
      {chatTarget && (
        <AccountRequestChatModal
          request={chatTarget}
          role="admin"
          api={api}
          onClose={() => setChatTarget(null)}
          onUpdated={(updated) => setRequests((prev) => prev.map((r) => (r._id === updated._id ? updated : r)))}
        />
      )}
      {redirectTarget && (
        <RedirectToTicketModal
          request={redirectTarget}
          onClose={() => setRedirectTarget(null)}
          onDone={() => { setRedirectTarget(null); load(); }}
        />
      )}
      {formatoTarget && (
        <FormatoFirmaModal request={formatoTarget} onClose={() => setFormatoTarget(null)} onPdf={showPdf} />
      )}
      {pdf && <PdfViewerModal url={pdf.url} title={pdf.title} onClose={closePdf} />}
    </div>
  );
}
