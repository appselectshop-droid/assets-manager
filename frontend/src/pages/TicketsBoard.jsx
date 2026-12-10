import Icon from '../components/Icon';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import * as XLSX from 'xlsx';
import TicketCard from './TicketCard';
import { useTicketsContext } from './TicketsLayout';
import { TICKET_TYPE_CONFIG, COLUMNS, PRIORITY_ORDER, PRIORITY_CONFIG, oneAssetLabel, assetsLabel, isOverdue } from './ticketShared';
import styles from './Tickets.module.css';

// Tablero general (kanban) — pedido explícito del usuario: mantenerlo tal
// cual estaba. El toggle "Todos / Mis Tickets" ya no vive en esta página —
// pedido explícito del usuario: se despliega en la MISMA barra lateral al
// presionar "Tickets" (ver TicketsLayout.jsx), así que aquí solo se LEE el
// scope elegido desde el query string (`?scope=`), no se decide aquí.
// Fecha que de verdad representa a la tarjeta en cada columna: la MISMA que
// ya muestra TicketCard abajo a la izquierda ("Hoy"/"3d" mientras sigue
// abierto, "Resuelto hace 3d" una vez resuelto/cerrado). Como un ticket
// abierto nunca tiene `resolvedAt`, esta sola expresión cubre las 4 columnas.
const columnDate = (t) => new Date(t.resolvedAt || t.createdAt);

// "Quien atiende" no significa lo mismo en todas las columnas (decisión
// explícita del usuario, 2026-10-29): en proceso es quien lo tiene asignado;
// en resuelto/cerrado es quien de verdad lo resolvió, que puede no ser el
// asignado (ej. un admin interviniendo en el ticket de un becario, ver
// entrada del 2026-09-14 en el CHANGELOG). No se hace fallback de uno al
// otro a propósito: lo que no trae `resolvedByName` se agrupa aparte, para
// no atribuirle a alguien una resolución que no es suya.
const SIN_REGISTRAR = 'Sin registrar';
const attendant = (t, colKey) =>
  ((colKey === 'resuelto' || colKey === 'cerrado' ? t.resolvedByName : t.assignedTo?.name) || '').trim();

// Filtros del tablero (2026-12-10, pedido del usuario: "llegan muchos y no sé
// cuál atender primero y quiero filtrarlos"). Aplican a las 4 columnas, encima
// del filtro de tipo. Las "señales" se suman (AND): marcar Vencidos + Le
// impide trabajar deja solo los que cumplen las dos.
const SIGNALS = [
  { key: 'vencido',    icon: '⏰', label: 'Vencidos',           test: (t) => isOverdue(t) },
  { key: 'bloquea',    icon: '⚠️', label: 'Le impide trabajar', test: (t) => !!t.blocksWork },
  { key: 'sinAsignar', icon: '🙋', label: 'Sin asignar',        test: (t) => !t.assignedTo && ['abierto', 'en_proceso'].includes(t.status) },
  { key: 'autorizar',  icon: '🔔', label: 'Esperando autorización', test: (t) => !!t.awaitingCloseAuthorization },
];
const priorityOf = (t) => t.priority || 'media';
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const searchText = (t) => norm([t.folio, t.subject, t.employeeName, t.assignedTo?.name, t.resolvedByName, t.erpSystem, assetsLabel(t.assetRefs), t.appRef?.name].join(' '));

// "Más urgente primero": vencidos, luego los que le impiden trabajar a
// alguien, luego por prioridad y, a igualdad, el que lleva más tiempo esperando.
const urgencyCompare = (a, b) => {
  const o = Number(isOverdue(b)) - Number(isOverdue(a));
  if (o) return o;
  const w = Number(!!b.blocksWork) - Number(!!a.blocksWork);
  if (w) return w;
  const p = PRIORITY_ORDER.indexOf(priorityOf(a)) - PRIORITY_ORDER.indexOf(priorityOf(b));
  if (p) return p;
  return new Date(a.createdAt) - new Date(b.createdAt);
};

export default function TicketsBoard() {
  const { tickets, loading, currentUser, setDetailTarget, assetIdFilter, clearAssetFilter } = useTicketsContext();
  const [typeFilter, setTypeFilter] = useState('');
  // Controles por columna (2026-10-29, pedido del usuario sobre una captura
  // del tablero): cada columna se ordena por su fecha, y las que ya tienen
  // dueño se pueden filtrar por quien atiende. "Abierto" solo trae el de
  // fecha — un ticket abierto todavía no lo está atendiendo nadie.
  const [colSort, setColSort] = useState({});
  const [colPerson, setColPerson] = useState({});
  const [query, setQuery] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [signals, setSignals] = useState([]);
  const toggleSignal = (k) => setSignals((prev) => (prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k]));
  const clearFilters = () => { setQuery(''); setPriorityFilter(''); setSignals([]); };
  const hasFilters = !!(query.trim() || priorityFilter || signals.length);
  const [searchParams] = useSearchParams();
  const scope = searchParams.get('scope') === 'mios' ? 'mios' : 'todos';

  const filteredAsset = assetIdFilter
    ? tickets.flatMap((t) => t.assetRefs || []).find((a) => a._id === assetIdFilter)
    : null;

  const scopedTickets = scope === 'mios' ? tickets.filter((t) => t.assignedTo?._id === currentUser.id) : tickets;
  const typedTickets = typeFilter ? scopedTickets.filter((t) => t.ticketType === typeFilter) : scopedTickets;
  const visibleTickets = useMemo(() => {
    const words = norm(query).split(/\s+/).filter(Boolean);
    const active = SIGNALS.filter((sg) => signals.includes(sg.key));
    return typedTickets.filter((t) => {
      if (priorityFilter && priorityOf(t) !== priorityFilter) return false;
      if (active.some((sg) => !sg.test(t))) return false;
      if (words.length) { const hay = searchText(t); if (!words.every((w) => hay.includes(w))) return false; }
      return true;
    });
  }, [typedTickets, query, priorityFilter, signals]);
  // Cuántos tickets pendientes (abierto/en proceso) cumplen cada señal, con
  // los demás filtros de tipo/alcance aplicados — para el número del chip.
  const signalCounts = useMemo(() => {
    const open = typedTickets.filter((t) => t.status === 'abierto' || t.status === 'en_proceso');
    return Object.fromEntries(SIGNALS.map((sg) => [sg.key, open.filter(sg.test).length]));
  }, [typedTickets]);

  // Descargar resueltos (2026-09-14, pedido relayado por el usuario: "dicen
  // los de erp que si les puedes hacer un botón de descargar todos los
  // tickets que han resuelto") — mismo patrón EXACTO ya usado en
  // TicketsSLA.jsx/TicketsCalificaciones.jsx (xlsx client-side, sin
  // endpoint nuevo en el backend: los datos ya están en `tickets`, que ya
  // viene acotado a solo ERP para un usuario ERP-only, ver GET /tickets).
  // Respeta los filtros de tipo/alcance que ya están puestos en el
  // tablero — si quieren "todos", solo hay que quitar los filtros antes.
  const resolvedTickets = useMemo(
    () => visibleTickets.filter((t) => t.status === 'resuelto' || t.status === 'cerrado'),
    [visibleTickets]
  );

  const handleExportResolved = () => {
    const rows = resolvedTickets.map((t) => ({
      'Folio': t.folio,
      'Asunto': t.subject,
      'Reportado por': t.employeeName,
      'Tipo': TICKET_TYPE_CONFIG[t.ticketType]?.label || t.ticketType,
      'Sistema ERP': t.erpSystem || '',
      'Estatus': t.status === 'cerrado' ? 'Cerrado' : 'Resuelto',
      'Resolución': t.resolution || '',
      'Resuelto por': t.resolvedByName || '',
      'Fecha de creación': new Date(t.createdAt).toLocaleString('es-MX'),
      'Fecha de resolución': t.resolvedAt ? new Date(t.resolvedAt).toLocaleString('es-MX') : '',
      'Calificación': t.satisfactionRating || '',
    }));
    if (rows.length === 0) return;
    const headers = Object.keys(rows[0]);
    const dataRows = rows.map((r) => headers.map((h) => r[h]));
    const meta = [
      ['TICKETS RESUELTOS'],
      ['Fecha de exportación:', new Date().toLocaleDateString('es-MX', { dateStyle: 'long' })],
      ['Total:', resolvedTickets.length],
      [],
      headers,
      ...dataRows,
    ];
    const ws = XLSX.utils.aoa_to_sheet(meta);
    ws['!cols'] = headers.map((h) => ({ wch: Math.max(h.length, ...rows.map((r) => String(r[h] ?? '').length), 12) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Tickets resueltos');
    const date = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `tickets_resueltos_${date}.xlsx`);
  };

  const board = useMemo(() => {
    const out = {};
    COLUMNS.forEach((c) => {
      const all = visibleTickets.filter((t) => t.status === c.key);
      const people = c.key === 'abierto'
        ? []
        : [...new Set(all.map((t) => attendant(t, c.key) || SIN_REGISTRAR))].sort((a, b) => a.localeCompare(b, 'es'));
      const person = colPerson[c.key] || '';
      // Si el filtro guardado ya no existe en la columna (porque cambió el
      // filtro de tipo o de alcance), igual se deja en la lista: así el
      // select no se queda en blanco y el chip sigue teniendo su ✕.
      if (person && !people.includes(person)) people.push(person);
      const list = (person ? all.filter((t) => (attendant(t, c.key) || SIN_REGISTRAR) === person) : all)
        .slice()
        .sort((a, b) => {
          const sort = colSort[c.key] || 'default';
          if (sort === 'nuevos') return columnDate(b) - columnDate(a);
          if (sort === 'viejos') return columnDate(a) - columnDate(b);
          if (sort === 'urgente') return urgencyCompare(a, b);
          // Default: el orden de siempre (prioridad y luego fecha), para no
          // cambiarle el tablero a quien no toque ningún control.
          const pDiff = PRIORITY_ORDER.indexOf(a.priority || 'media') - PRIORITY_ORDER.indexOf(b.priority || 'media');
          if (pDiff !== 0) return pDiff;
          return new Date(b.createdAt) - new Date(a.createdAt);
        });
      out[c.key] = { total: all.length, people, person, sort: colSort[c.key] || 'default', list };
    });
    return out;
  }, [visibleTickets, colSort, colPerson]);

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.headerIcon}><Icon e="🎫" /></div>
          <div>
            <h1 className={styles.title}>Tickets</h1>
            <p className={styles.subtitle}>Soporte reportado por el equipo — ligado al equipo específico, no a la persona.</p>
          </div>
        </div>
        <button type="button" className={styles.btnPrimary} onClick={handleExportResolved} disabled={resolvedTickets.length === 0}>
          <Icon e="📊" /> Descargar resueltos ({resolvedTickets.length})
        </button>
      </div>

      {assetIdFilter && (
        <div className={styles.assetFilterBar}>
          <Icon e="🎫" /> Filtrando por activo{filteredAsset ? `: ${oneAssetLabel(filteredAsset)}` : ''} ({tickets.length})
          <button type="button" className={styles.btnLink} onClick={clearAssetFilter}><Icon e="✕" /> Quitar filtro</button>
        </div>
      )}

      <div className={styles.controlsRow}>
        <div className={styles.tabs}>
          <button className={`${styles.tab} ${!typeFilter ? styles.tabActive : ''}`} onClick={() => setTypeFilter('')}>Todos los tipos</button>
          {Object.entries(TICKET_TYPE_CONFIG).map(([key, cfg]) => (
            <button key={key} className={`${styles.tab} ${typeFilter === key ? styles.tabActive : ''}`} onClick={() => setTypeFilter(key)}>
              <Icon e={cfg.icon} /> {cfg.label}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.filterBar}>
        <input
          type="search"
          className={styles.filterSearch}
          placeholder="Buscar folio, asunto, quién reporta, equipo…"
          aria-label="Buscar tickets"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select className={styles.filterSelect} aria-label="Filtrar por prioridad" value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)}>
          <option value="">Prioridad: todas</option>
          {PRIORITY_ORDER.map((p) => <option key={p} value={p}>{PRIORITY_CONFIG[p].label}</option>)}
        </select>
        <div className={styles.filterChips}>
          {SIGNALS.map((sg) => {
            const on = signals.includes(sg.key);
            return (
              <button key={sg.key} type="button" aria-pressed={on}
                className={`${styles.filterChip} ${on ? styles.filterChipOn : ''}`}
                onClick={() => toggleSignal(sg.key)}>
                <Icon e={sg.icon} /> {sg.label}
                <span className={styles.filterChipCount}>{signalCounts[sg.key]}</span>
              </button>
            );
          })}
        </div>
        {hasFilters && (
          <button type="button" className={styles.btnLink} onClick={clearFilters}>
            <Icon e="✕" /> Quitar filtros ({visibleTickets.length} de {typedTickets.length})
          </button>
        )}
      </div>

      {loading ? (
        <p className={styles.empty}>Cargando...</p>
      ) : (
        <div className={styles.board}>
          {COLUMNS.map((col) => {
            const data = board[col.key];
            const personLabel = col.key === 'en_proceso' ? 'Quien atiende' : 'Quien resolvió';
            return (
              <div key={col.key} className={styles.column} style={{ '--col-accent': col.accent }}>
                <div className={styles.columnHeader}>
                  <span className={styles.columnTitle}>{col.label}</span>
                  <span className={styles.columnCount}>{data.list.length}</span>
                </div>
                <div className={styles.columnTools}>
                  <select
                    className={styles.columnSelect}
                    aria-label={`Ordenar ${col.label} por fecha`}
                    value={data.sort}
                    onChange={(e) => setColSort((prev) => ({ ...prev, [col.key]: e.target.value }))}
                  >
                    <option value="default">Prioridad y fecha</option>
                    {(col.key === 'abierto' || col.key === 'en_proceso') && <option value="urgente">Más urgente primero</option>}
                    <option value="nuevos">Más recientes primero</option>
                    <option value="viejos">Más antiguos primero</option>
                  </select>
                  {col.key !== 'abierto' && data.people.length > 0 && (
                    <select
                      className={styles.columnSelect}
                      aria-label={`Filtrar ${col.label} por ${personLabel.toLowerCase()}`}
                      value={data.person}
                      onChange={(e) => setColPerson((prev) => ({ ...prev, [col.key]: e.target.value }))}
                    >
                      <option value="">{personLabel}: todos</option>
                      {data.people.map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  )}
                </div>
                {data.person && (
                  <div className={styles.columnFilterChip}>
                    <span><Icon e="👤" /> {data.person} — {data.list.length} de {data.total}</span>
                    <button aria-label="Quitar filtro"
                      type="button"
                      className={styles.columnFilterClear}
                      title="Quitar filtro"
                      onClick={() => setColPerson((prev) => ({ ...prev, [col.key]: '' }))}
                    >
                      <Icon e="✕" />
                    </button>
                  </div>
                )}
                <div className={styles.columnList}>
                  {data.list.length === 0 ? (
                    <p className={styles.columnEmpty}>{data.person || hasFilters ? 'Nadie con ese filtro' : 'Sin tickets'}</p>
                  ) : (
                    data.list.map((t) => (
                      <TicketCard key={t._id} ticket={t} onClick={() => setDetailTarget(t)} />
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
