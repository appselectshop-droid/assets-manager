import Icon from '../components/Icon';
import { useEffect, useState, lazy, Suspense } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { ASSET_TYPE_LABELS, TYPE_ICONS, ASSET_GROUPS, SPECS_FIELDS, ACCESSORY_TYPE_LABELS } from '../config/assetFields';
import usePdfViewer from '../hooks/usePdfViewer';
import PdfViewerModal from '../components/PdfViewerModal';
import PhotoCropModal from '../components/PhotoCropModal';
import styles from './EmployeeDetail.module.css';
import pageStyles from './Page.module.css';
import assetStyles from './Assets.module.css';

// Carga perezosa — mismo criterio que Assets.jsx: tesseract.js pesa varios
// cientos de KB, no tiene caso meterlo al bundle principal.
const OcrCaptureModal = lazy(() => import('../components/OcrCaptureModal'));

const TYPE_TABS = [
  { key: '',              label: 'Todos',             icon: '📋' },
  { key: 'laptop',        label: 'Laptop',            icon: '💻' },
  { key: 'escritorio',    label: 'Escritorio',        icon: '🖥️' },
  { key: 'all_in_one',    label: 'All-in-One',        icon: '🖥️' },
  { key: 'celular',       label: 'Celular',           icon: '📱' },
  { key: 'linea_telefonica', label: 'Línea Telefónica', icon: '📞' },
  { key: 'tablet',        label: 'Tablet',            icon: '📱' },
  { key: 'monitor',       label: 'Monitor',           icon: '🖥️' },
  { key: 'mouse',         label: 'Mouse',             icon: '🖱️' },
  { key: 'teclado',       label: 'Teclado',           icon: '⌨️' },
  { key: 'cargador_laptop',  label: 'Cargador Laptop',  icon: '🔌' },
  { key: 'cargador_celular', label: 'Cargador Celular', icon: '🔌' },
  { key: 'accesorio',     label: 'Accesorio',         icon: '🎧' },
  { key: 'otro',          label: 'Otro',              icon: '📦' },
];

function assetSearchText(a) {
  return [
    a.brand, a.model, a.serialNumber, a.inventoryTag,
    a.specs?.imei, a.specs?.imei2, a.specs?.lineNumber,
    a.specs?.carrier, a.specs?.contractNumber, a.specs?.businessName,
    a.specs?.processor, a.specs?.ram,
  ].filter(Boolean).join(' ').toLowerCase();
}

function buildEmptySpecs(type) {
  const fields = SPECS_FIELDS[type] || [];
  const specs = {};
  fields.forEach((f) => { specs[f.key] = f.type === 'boolean' ? false : ''; });
  return specs;
}

function SpecsField({ field, value, onChange }) {
  if (field.type === 'boolean') {
    return (
      <label className={assetStyles.checkLabel}>
        <input
          type="checkbox"
          checked={!!value}
          onChange={(e) => onChange(field.key, e.target.checked)}
          className={assetStyles.checkbox}
        />
        {field.label}
      </label>
    );
  }
  if (field.type === 'select') {
    return (
      <div className={`${assetStyles.field} ${field.col === 2 ? assetStyles.colSpan2 : ''}`}>
        <label>{field.label}</label>
        <select value={value || ''} onChange={(e) => onChange(field.key, e.target.value)}>
          <option value="">Seleccionar...</option>
          {field.options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      </div>
    );
  }
  return (
    <div className={`${assetStyles.field} ${field.col === 2 ? assetStyles.colSpan2 : ''}`}>
      <label>{field.label}</label>
      <input
        value={value || ''}
        onChange={(e) => onChange(field.key, e.target.value)}
        placeholder={field.placeholder}
      />
    </div>
  );
}

function CreateAssetModal({ onClose, onCreated }) {
  const [common, setCommon] = useState({
    type: 'laptop', brand: '', model: '', serialNumber: '',
    inventoryTag: '', purchaseDate: '', cost: '', notes: '',
  });
  const [specs, setSpecs] = useState(buildEmptySpecs('laptop'));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Foto + OCR — pedido explícito del usuario (2026-09-08): este modal
  // rápido ("+ Registrar activo" desde la ficha del empleado) no tenía
  // ninguna de las dos, a diferencia del alta normal en Assets.jsx. Mismo
  // patrón: foto se recorta antes de guardarse, OCR llena Modelo/No. de
  // serie leyendo con la cámara.
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreview, setPhotoPreview] = useState(null);
  const [cropSrc, setCropSrc] = useState(null);
  const [cropSrcOwned, setCropSrcOwned] = useState(false);
  const [ocrOpen, setOcrOpen] = useState(false);

  useEffect(() => () => { if (photoPreview) URL.revokeObjectURL(photoPreview); }, [photoPreview]);

  const handlePhotoChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCropSrc(URL.createObjectURL(file));
    setCropSrcOwned(true);
    e.target.value = '';
  };
  const closeCrop = () => {
    if (cropSrcOwned && cropSrc) URL.revokeObjectURL(cropSrc);
    setCropSrc(null);
    setCropSrcOwned(false);
  };
  const handleCropConfirm = (blob) => {
    const file = new File([blob], 'foto.jpg', { type: 'image/jpeg' });
    setPhotoFile(file);
    setPhotoPreview(URL.createObjectURL(blob));
    closeCrop();
  };
  const handleCropCancel = () => closeCrop();
  const reopenCrop = () => { setCropSrc(photoPreview); setCropSrcOwned(false); };

  const handleTypeChange = (type) => {
    setCommon((c) => ({ ...c, type }));
    setSpecs(buildEmptySpecs(type));
  };

  const setSpec = (key, val) => setSpecs((s) => ({ ...s, [key]: val }));

  // Monitor/mouse/teclado/cargadores... — pedido explícito del usuario
  // (2026-09-08): "que los campos se vayan al lugar correcto: monitor
  // (accesorios), mouse (accesorios), equipo de computo (activos)". Este
  // modal siempre creaba con category:'equipo' (default del schema) sin
  // importar el tipo elegido — un monitor registrado aquí no aparecía en
  // Accesorios ni se podía llevar su stock. ACCESSORY_TYPE_LABELS ya es la
  // fuente de verdad de qué tipos son accesorio (Accessories.jsx filtra por
  // ella) — si el tipo elegido vive ahí, se guarda como accesorio
  // (stockTotal 1, una sola pieza) en vez de activo individual.
  const isAccessoryType = !!ACCESSORY_TYPE_LABELS[common.type];

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const payload = {
        ...common,
        cost: common.cost !== '' ? Number(common.cost) : null,
        specs,
        status: 'disponible',
        category: isAccessoryType ? 'accesorio' : 'equipo',
        stockTotal: isAccessoryType ? 1 : null,
      };
      const { data } = await api.post('/assets', payload);
      if (photoFile) {
        const fd = new FormData();
        fd.append('photo', photoFile);
        await api.post(`/assets/${data._id}/photo`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      }
      onCreated(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Error al registrar');
      setSaving(false);
    }
  };

  const specFields = SPECS_FIELDS[common.type] || [];
  const boolFields = specFields.filter((f) => f.type === 'boolean');
  const otherFields = specFields.filter((f) => f.type !== 'boolean');

  return (
    <>
    <div className={styles.overlayTop} onClick={onClose}>
      <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={assetStyles.modalHeader}>
          <span className={assetStyles.modalIcon}><Icon e={TYPE_ICONS[common.type]} /></span>
          <h2 className={assetStyles.modalTitle}>Registrar nuevo activo</h2>
          <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>

        <form onSubmit={handleSubmit} className={assetStyles.form}>
          {error && <p className={assetStyles.formError}>{error}</p>}

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Tipo de activo</p>
            <div className={assetStyles.typeGrid}>
              {ASSET_GROUPS.map((g) => (
                <div key={g.label}>
                  <p className={assetStyles.groupLabel}><Icon e={g.icon} /> {g.label}</p>
                  <div className={assetStyles.typeBtns}>
                    {g.types.map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`${assetStyles.typeBtn} ${common.type === t ? assetStyles.typeBtnActive : ''}`}
                        onClick={() => handleTypeChange(t)}
                      >
                        {ASSET_TYPE_LABELS[t]}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            {isAccessoryType && (
              <p className={assetStyles.fieldWarning}>
                <Icon e="🗂️" /> {ASSET_TYPE_LABELS[common.type]} se registra como <strong>Accesorio</strong> (aparecerá en esa página, no en Activos).
              </p>
            )}
          </div>

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Datos generales</p>
            <div className={assetStyles.grid}>
              <div className={assetStyles.field}>
                <label>Marca</label>
                <input value={common.brand} onChange={(e) => setCommon({ ...common, brand: e.target.value })} placeholder="Dell / Apple / HP..." />
              </div>
              <div className={assetStyles.field}>
                <label>Modelo</label>
                <div className={assetStyles.inputWithCamera}>
                  <input value={common.model} onChange={(e) => setCommon({ ...common, model: e.target.value })} placeholder="Latitude 5540 / iPhone 14..." />
                  <button aria-label="Leer con cámara" type="button" className={assetStyles.cameraBtn} title="Leer con cámara" onClick={() => setOcrOpen(true)}><Icon e="📷" /></button>
                </div>
              </div>
              <div className={assetStyles.field}>
                <label>No. de serie</label>
                <div className={assetStyles.inputWithCamera}>
                  <input value={common.serialNumber} onChange={(e) => setCommon({ ...common, serialNumber: e.target.value })} placeholder="SN12345678" />
                  <button aria-label="Leer con cámara" type="button" className={assetStyles.cameraBtn} title="Leer con cámara" onClick={() => setOcrOpen(true)}><Icon e="📷" /></button>
                </div>
              </div>
              <div className={assetStyles.field}>
                <label>Etiqueta inventario</label>
                <input value={common.inventoryTag} onChange={(e) => setCommon({ ...common, inventoryTag: e.target.value })} placeholder="INV-001" />
              </div>
              <div className={assetStyles.field}>
                <label>Fecha de compra</label>
                <input type="date" value={common.purchaseDate} onChange={(e) => setCommon({ ...common, purchaseDate: e.target.value })} />
              </div>
              <div className={assetStyles.field}>
                <label>Costo</label>
                <input type="number" min="0" step="0.01" value={common.cost} onChange={(e) => setCommon({ ...common, cost: e.target.value })} placeholder="0.00" />
              </div>
            </div>
          </div>

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Foto (opcional)</p>
            <div className={assetStyles.photoWrap}>
              {photoPreview && (
                <img src={photoPreview} alt="" className={assetStyles.photoPreview} />
              )}
              <div className={assetStyles.photoActions}>
                <label className={assetStyles.photoInputLabel}>
                  <Icon e="📷" /> {photoPreview ? 'Cambiar foto' : 'Tomar / subir foto'}
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handlePhotoChange}
                    className={assetStyles.photoInputHidden}
                  />
                </label>
                {photoPreview && (
                  <button type="button" className={assetStyles.btnCancel} onClick={reopenCrop}>
                    <Icon e="✂️" /> Recortar
                  </button>
                )}
              </div>
            </div>
          </div>

          {otherFields.length > 0 && (
            <div className={assetStyles.section}>
              <p className={assetStyles.sectionLabel}>Especificaciones — {ASSET_TYPE_LABELS[common.type]}</p>
              <div className={assetStyles.grid}>
                {otherFields.map((f) => (
                  <SpecsField key={f.key} field={f} value={specs[f.key]} onChange={setSpec} />
                ))}
              </div>
            </div>
          )}

          {boolFields.length > 0 && (
            <div className={assetStyles.section}>
              <p className={assetStyles.sectionLabel}>Accesorios incluidos</p>
              <div className={assetStyles.checkGrid}>
                {boolFields.map((f) => (
                  <SpecsField key={f.key} field={f} value={specs[f.key]} onChange={setSpec} />
                ))}
              </div>
            </div>
          )}

          <div className={assetStyles.section}>
            <div className={assetStyles.field}>
              <label>Notas adicionales</label>
              <input value={common.notes} onChange={(e) => setCommon({ ...common, notes: e.target.value })} placeholder="Observaciones, condición, etc." />
            </div>
          </div>

          <div className={assetStyles.modalActions}>
            <button type="button" className={assetStyles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="submit" className={assetStyles.btnPrimary} disabled={saving}>
              {saving ? 'Registrando...' : 'Registrar activo'}
            </button>
          </div>
        </form>
      </div>
    </div>
    <Suspense fallback={null}>
      {ocrOpen && (
        <OcrCaptureModal
          targets={[
            { key: 'model', label: 'Modelo' },
            { key: 'serialNumber', label: 'No. de serie' },
          ]}
          onAssign={(key, text) => {
            if (key === 'model') setCommon((c) => ({ ...c, model: text }));
            if (key === 'serialNumber') setCommon((c) => ({ ...c, serialNumber: text }));
          }}
          onClose={() => setOcrOpen(false)}
        />
      )}
    </Suspense>
    {cropSrc && (
      <PhotoCropModal src={cropSrc} onConfirm={handleCropConfirm} onCancel={handleCropCancel} />
    )}
    </>
  );
}

function AssetCard({ asset, selected, onSelect }) {
  const isPhone = ['celular', 'linea_telefonica', 'tablet'].includes(asset.type);
  const isComputo = ['laptop', 'escritorio', 'all_in_one'].includes(asset.type);

  return (
    <div
      className={`${styles.assetCard} ${selected ? styles.assetCardSelected : ''}`}
      onClick={() => onSelect(asset._id)}
    >
      <div className={styles.cardCheck}>
        {selected ? <Icon e="✓" /> : ''}
      </div>
      <div className={styles.cardIcon}><Icon e={TYPE_ICONS[asset.type] || <Icon e="📦" />} /></div>
      <div className={styles.cardBody}>
        <div className={styles.cardTop}>
          <span className={styles.cardType}>{ASSET_TYPE_LABELS[asset.type] || asset.type}</span>
          <span className={styles.cardBrand}>{asset.brand} {asset.model}</span>
        </div>
        <div className={styles.cardMeta}>
          {asset.serialNumber && <span>Serie: <strong>{asset.serialNumber}</strong></span>}
          {asset.inventoryTag  && <span>Inv: <strong>{asset.inventoryTag}</strong></span>}
          {isPhone && asset.specs?.imei       && <span>IMEI: <strong>{asset.specs.imei}</strong></span>}
          {isPhone && asset.specs?.lineNumber && <span>Línea: <strong>{asset.specs.lineNumber}</strong></span>}
          {isPhone && asset.specs?.carrier    && <span>{asset.specs.carrier}</span>}
          {isComputo && asset.specs?.processor && <span>{asset.specs.processor}</span>}
          {isComputo && asset.specs?.ram       && <span>{asset.specs.ram}</span>}
          {asset.specs?.contractNumber && <span>Contrato: <strong>{asset.specs.contractNumber}</strong></span>}
        </div>
      </div>
    </div>
  );
}

function EditAssignmentModal({ assignment, onClose, onDone }) {
  const asset = assignment.asset;
  const [common, setCommon] = useState({
    type: asset.type,
    brand: asset.brand || '',
    model: asset.model || '',
    serialNumber: asset.serialNumber || '',
    inventoryTag: asset.inventoryTag || '',
    purchaseDate: asset.purchaseDate ? asset.purchaseDate.slice(0, 10) : '',
    cost: asset.cost != null ? String(asset.cost) : '',
    notes: asset.notes || '',
  });
  const [specs, setSpecs] = useState({ ...(buildEmptySpecs(asset.type)), ...(asset.specs || {}) });
  const [assignmentNotes, setAssignmentNotes] = useState(assignment.notes || '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleTypeChange = (type) => {
    setCommon((c) => ({ ...c, type }));
    setSpecs(buildEmptySpecs(type));
  };

  const setSpec = (key, val) => setSpecs((s) => ({ ...s, [key]: val }));

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const payload = { ...common, cost: common.cost !== '' ? Number(common.cost) : null, specs };
      await api.put(`/assets/${asset._id}`, payload);
      await api.put(`/assignments/${assignment._id}`, { notes: assignmentNotes });
      onDone();
      onClose();
    } catch (err) {
      setError(err.response?.data?.message || 'Error al guardar');
      setSaving(false);
    }
  };

  const specFields = SPECS_FIELDS[common.type] || [];
  const boolFields = specFields.filter((f) => f.type === 'boolean');
  const otherFields = specFields.filter((f) => f.type !== 'boolean');

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={assetStyles.modalHeader}>
          <span className={assetStyles.modalIcon}><Icon e={TYPE_ICONS[common.type]} /></span>
          <h2 className={assetStyles.modalTitle}>Editar activo asignado</h2>
          <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>

        <form onSubmit={handleSubmit} className={assetStyles.form}>
          {error && <p className={assetStyles.formError}>{error}</p>}

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Tipo de activo</p>
            <div className={assetStyles.typeGrid}>
              {ASSET_GROUPS.map((g) => (
                <div key={g.label}>
                  <p className={assetStyles.groupLabel}><Icon e={g.icon} /> {g.label}</p>
                  <div className={assetStyles.typeBtns}>
                    {g.types.map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`${assetStyles.typeBtn} ${common.type === t ? assetStyles.typeBtnActive : ''}`}
                        onClick={() => handleTypeChange(t)}
                      >
                        {ASSET_TYPE_LABELS[t]}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Datos generales</p>
            <div className={assetStyles.grid}>
              <div className={assetStyles.field}>
                <label>Marca</label>
                <input value={common.brand} onChange={(e) => setCommon({ ...common, brand: e.target.value })} placeholder="Dell / Apple / HP..." />
              </div>
              <div className={assetStyles.field}>
                <label>Modelo</label>
                <input value={common.model} onChange={(e) => setCommon({ ...common, model: e.target.value })} placeholder="Latitude 5540 / iPhone 14..." />
              </div>
              <div className={assetStyles.field}>
                <label>No. de serie</label>
                <input value={common.serialNumber} onChange={(e) => setCommon({ ...common, serialNumber: e.target.value })} placeholder="SN12345678" />
              </div>
              <div className={assetStyles.field}>
                <label>Etiqueta inventario</label>
                <input value={common.inventoryTag} onChange={(e) => setCommon({ ...common, inventoryTag: e.target.value })} placeholder="INV-001" />
              </div>
              <div className={assetStyles.field}>
                <label>Fecha de compra</label>
                <input type="date" value={common.purchaseDate} onChange={(e) => setCommon({ ...common, purchaseDate: e.target.value })} />
              </div>
              <div className={assetStyles.field}>
                <label>Costo</label>
                <input type="number" min="0" step="0.01" value={common.cost} onChange={(e) => setCommon({ ...common, cost: e.target.value })} placeholder="0.00" />
              </div>
            </div>
          </div>

          {otherFields.length > 0 && (
            <div className={assetStyles.section}>
              <p className={assetStyles.sectionLabel}>Especificaciones — {ASSET_TYPE_LABELS[common.type]}</p>
              <div className={assetStyles.grid}>
                {otherFields.map((f) => (
                  <SpecsField key={f.key} field={f} value={specs[f.key]} onChange={setSpec} />
                ))}
              </div>
            </div>
          )}

          {boolFields.length > 0 && (
            <div className={assetStyles.section}>
              <p className={assetStyles.sectionLabel}>Accesorios incluidos</p>
              <div className={assetStyles.checkGrid}>
                {boolFields.map((f) => (
                  <SpecsField key={f.key} field={f} value={specs[f.key]} onChange={setSpec} />
                ))}
              </div>
            </div>
          )}

          <div className={assetStyles.section}>
            <p className={assetStyles.sectionLabel}>Notas</p>
            <div className={assetStyles.grid}>
              <div className={assetStyles.field}>
                <label>Notas del activo</label>
                <input value={common.notes} onChange={(e) => setCommon({ ...common, notes: e.target.value })} placeholder="Observaciones, condición, etc." />
              </div>
              <div className={assetStyles.field}>
                <label>Notas de asignación</label>
                <input value={assignmentNotes} onChange={(e) => setAssignmentNotes(e.target.value)} placeholder="Razón de asignación, etc." />
              </div>
            </div>
          </div>

          <div className={assetStyles.modalActions}>
            <button type="button" className={assetStyles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="submit" className={assetStyles.btnPrimary} disabled={saving}>
              {saving ? 'Guardando...' : 'Guardar cambios'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function AssignAccountModal({ availableAccounts, onClose, onAssign, saving, title = 'Asignar cuenta de plataforma' }) {
  const [selectedId, setSelectedId] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!selectedId) return;
    onAssign(selectedId);
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={assetStyles.modalHeader}>
          <h2 className={assetStyles.modalTitle}>{title}</h2>
          <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
        </div>

        <form onSubmit={handleSubmit} className={assetStyles.form}>
          {availableAccounts.length === 0 ? (
            <p className={pageStyles.empty}>No hay cuentas disponibles para reciclar. Crea una nueva desde Cuentas de Plataformas.</p>
          ) : (
            <div className={assetStyles.field}>
              <label>Cuenta disponible *</label>
              <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} required>
                <option value="">Selecciona una cuenta</option>
                {availableAccounts.map((a) => (
                  <option key={a._id} value={a._id}>{a.platform} — {a.username}</option>
                ))}
              </select>
            </div>
          )}

          <div className={assetStyles.modalActions}>
            <button type="button" className={assetStyles.btnCancel} onClick={onClose}>Cancelar</button>
            <button type="submit" className={assetStyles.btnPrimary} disabled={saving || availableAccounts.length === 0}>
              {saving ? 'Asignando...' : 'Asignar'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function AssignModal({ employee, currentAssignments, onClose, onDone }) {
  const [allAssets, setAllAssets] = useState([]);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [selected, setSelected] = useState('');
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  // Celular + Línea Telefónica juntos (2026-08-04) — pedido explícito del
  // usuario: si el activo elegido es un celular SIN línea propia, o una
  // línea telefónica sola, se ofrece asignar también su pareja (el celular
  // que le va a esa línea, o la línea para ese celular) en el mismo paso —
  // dos Assignment separados por dentro (ver POST /assignments), ligados
  // por pairedAssignment nada más para que la responsiva los muestre
  // juntos. Se devuelven/liberan cada uno por su cuenta, sin importar esto.
  const [pairSelected, setPairSelected] = useState('');

  const loadAssets = () => {
    api.get('/assets?status=disponible').then(({ data }) => setAllAssets(data));
  };

  useEffect(() => { loadAssets(); }, []);
  useEffect(() => { setPairSelected(''); }, [selected]);

  const filtered = allAssets.filter((a) => {
    const matchType = !typeFilter || a.type === typeFilter;
    const matchSearch = !search || assetSearchText(a).includes(search.toLowerCase());
    return matchType && matchSearch;
  });

  const handleAssign = async (e) => {
    e.preventDefault();
    if (!selected) return;
    setLoading(true);
    try {
      const { data: assignment1 } = await api.post('/assignments', { employee: employee._id, asset: selected, notes });
      if (pairSelected) {
        // "existing:<assignmentId>" — pedido explícito del usuario
        // (2026-09-15): "a las personas que les separé la línea, no me
        // estás vinculando el nuevo teléfono con esa línea... si ya le
        // quité esa línea pues ya asígnale el teléfono". Antes la lista de
        // "pareja" solo traía activos DISPONIBLES (nunca uno que este mismo
        // empleado ya tuviera asignado, aunque estuviera sin vincular) —
        // ahora, si eligieron una de esas, se vincula la asignación YA
        // existente (PUT /:id/pair) en vez de crear una nueva.
        if (pairSelected.startsWith('existing:')) {
          const existingId = pairSelected.slice('existing:'.length);
          await api.put(`/assignments/${existingId}/pair`, { pairedAssignment: assignment1._id });
        } else {
          await api.post('/assignments', { employee: employee._id, asset: pairSelected, notes, pairedAssignment: assignment1._id });
        }
      }
      onDone();
      onClose();
    } catch (err) {
      alert(err.response?.data?.message || 'Error al asignar');
    } finally {
      setLoading(false);
    }
  };

  const selectedAsset = allAssets.find((a) => a._id === selected);

  // El celular tiene que estar "limpio" (sin lineNumber propio) para poder
  // ofrecerle una línea aparte — uno que ya trae su línea embebida no
  // necesita pareja, es el caso de siempre.
  const pairCandidates = !selectedAsset ? [] : (
    selectedAsset.type === 'celular' && !selectedAsset.specs?.lineNumber
      ? allAssets.filter((a) => a.type === 'linea_telefonica')
      : selectedAsset.type === 'linea_telefonica'
        ? allAssets.filter((a) => a.type === 'celular' && !a.specs?.lineNumber)
        : []
  );
  // Pareja que ESTE MISMO empleado ya tiene asignada pero sin vincular
  // (ej. se le quitó el celular pero conservó su línea) — no vive en
  // `allAssets` (solo trae `status=disponible`), así que sin esto nunca
  // aparecía como opción al asignarle un celular nuevo.
  const existingPairCandidates = !selectedAsset ? [] : (
    selectedAsset.type === 'celular' && !selectedAsset.specs?.lineNumber
      ? (currentAssignments || []).filter((a) => a.asset?.type === 'linea_telefonica' && !a.pairedAssignment)
      : selectedAsset.type === 'linea_telefonica'
        ? (currentAssignments || []).filter((a) => a.asset?.type === 'celular' && !a.asset?.specs?.lineNumber && !a.pairedAssignment)
        : []
  );
  const pairLabel = selectedAsset?.type === 'linea_telefonica' ? 'celular' : 'línea telefónica';

  const handleAssetCreated = (newAsset) => {
    setShowCreate(false);
    setAllAssets((prev) => [...prev, newAsset]);
    loadAssets();
    setSelected(newAsset._id);
    setTypeFilter('');
    setSearch('');
  };

  return (
    <>
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.assignModal} onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div className={styles.assignHeader}>
          <div>
            <h2 className={styles.assignTitle}>Asignar activo</h2>
            <p className={styles.assignSub}>Para: <strong>{employee.name}</strong></p>
          </div>
          <div className={styles.assignHeaderActions}>
            <button className={styles.btnNewAsset} onClick={() => setShowCreate(true)}>
              + Registrar activo
            </button>
            <button aria-label="Cerrar" className={styles.closeBtn} onClick={onClose}><Icon e="✕" /></button>
          </div>
        </div>

        {/* Tipo tabs */}
        <div className={styles.typeTabs}>
          {TYPE_TABS.map((t) => {
            const count = t.key
              ? allAssets.filter((a) => a.type === t.key).length
              : allAssets.length;
            if (t.key && count === 0) return null;
            return (
              <button
                key={t.key}
                className={`${styles.typeTab} ${typeFilter === t.key ? styles.typeTabActive : ''}`}
                onClick={() => { setTypeFilter(t.key); setSelected(''); setSearch(''); }}
              >
                <span><Icon e={t.icon} /></span>
                <span className={styles.typeTabLabel}>{t.label}</span>
                <span className={styles.typeTabCount}>{count}</span>
              </button>
            );
          })}
        </div>

        {/* Búsqueda */}
        <div className={styles.searchWrap}>
          <input
            className={styles.searchInput}
            placeholder="Buscar por serie, IMEI, línea, marca, modelo, contrato..."
            value={search}
            onChange={(e) => { setSearch(e.target.value); setSelected(''); }}
            autoFocus
          />
          {search && (
            <button aria-label="Cerrar" className={styles.clearSearch} onClick={() => setSearch('')}><Icon e="✕" /></button>
          )}
        </div>

        {/* Lista de activos */}
        <div className={styles.assetList}>
          {filtered.length === 0 ? (
            <div className={styles.emptyList}>
              <span><Icon e="🔍" /></span>
              <p>Sin activos disponibles{typeFilter ? ` del tipo seleccionado` : ''}</p>
              <button className={styles.btnNewAssetEmpty} onClick={() => setShowCreate(true)}>
                + Registrar nuevo activo
              </button>
            </div>
          ) : (
            filtered.map((a) => (
              <AssetCard
                key={a._id}
                asset={a}
                selected={selected === a._id}
                onSelect={setSelected}
              />
            ))
          )}
        </div>

        {/* Footer con activo seleccionado + notas + botón */}
        <form onSubmit={handleAssign} className={styles.assignFooter}>
          {selectedAsset ? (
            <div className={styles.selectedSummary}>
              <span className={styles.selectedIcon}><Icon e={TYPE_ICONS[selectedAsset.type]} /></span>
              <div>
                <p className={styles.selectedName}>{selectedAsset.brand} {selectedAsset.model}</p>
                <p className={styles.selectedSub}>
                  {ASSET_TYPE_LABELS[selectedAsset.type]}
                  {selectedAsset.serialNumber && ` · ${selectedAsset.serialNumber}`}
                </p>
              </div>
            </div>
          ) : (
            <p className={styles.noSelection}>Selecciona un activo de la lista</p>
          )}

          {(pairCandidates.length > 0 || existingPairCandidates.length > 0) && (
            <div className={styles.footerRow} style={{ marginTop: '0.4rem' }}>
              <select
                className={styles.notesInput}
                value={pairSelected}
                onChange={(e) => setPairSelected(e.target.value)}
              >
                <option value="">¿También asignarle/vincular una {pairLabel}? (opcional)</option>
                {existingPairCandidates.map((a) => (
                  <option key={`existing:${a._id}`} value={`existing:${a._id}`}>
                    {a.asset.type === 'linea_telefonica'
                      ? `${a.asset.specs?.lineNumber || 'Línea'} (${a.asset.specs?.carrier || 'sin operadora'}) — ya la tiene, vincular`
                      : `${a.asset.brand} ${a.asset.model} — ya lo tiene, vincular`.trim()}
                  </option>
                ))}
                {pairCandidates.map((a) => (
                  <option key={a._id} value={a._id}>
                    {a.type === 'linea_telefonica'
                      ? `${a.specs?.lineNumber || 'Línea'} (${a.specs?.carrier || 'sin operadora'})`
                      : `${a.brand} ${a.model}`.trim()}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className={styles.footerRow}>
            <input
              className={styles.notesInput}
              placeholder="Notas (opcional)"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
            <button
              type="submit"
              className={styles.btnAssign}
              disabled={!selected || loading}
            >
              {loading ? 'Asignando...' : 'Asignar'}
            </button>
          </div>
        </form>

      </div>
    </div>
    {showCreate && (
      <CreateAssetModal
        onClose={() => setShowCreate(false)}
        onCreated={handleAssetCreated}
      />
    )}
    </>
  );
}

export default function EmployeeDetail() {
  // Leído dentro del componente (no a nivel de módulo) para que sea el
  // permiso vigente en cada visita — ver mismo fix en Stock.jsx/AccountRequests.jsx.
  const currentUser = JSON.parse(localStorage.getItem('user') || '{}');
  const { id } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [showAssign, setShowAssign] = useState(false);
  const [editingAssignment, setEditingAssignment] = useState(null);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  // Activo para el que se está preguntando "¿formato nuevo o anterior?" antes
  // de descargar — mientras RH no autorice usar la nueva, Sistemas sigue
  // necesitando la de siempre para algunos casos.
  const [formatChoiceAsset, setFormatChoiceAsset] = useState(null);
  const { pdf, showPdf, closePdf } = usePdfViewer();

  const [gmailAccounts, setGmailAccounts] = useState([]);
  const [platformAccounts, setPlatformAccounts] = useState([]);
  const [erpAccounts, setErpAccounts] = useState([]);
  const [visiblePw, setVisiblePw] = useState(new Set());
  const [showAssignAccount, setShowAssignAccount] = useState(false);
  const [assignAccountKind, setAssignAccountKind] = useState('platform'); // 'platform' | 'erp'
  const [availableAccounts, setAvailableAccounts] = useState([]);
  const [assignAccountSaving, setAssignAccountSaving] = useState(false);
  const [confirmUnassignAccount, setConfirmUnassignAccount] = useState(null); // incluye _kind: 'platform' | 'erp' | 'gmail'
  const [unassignAccountLoading, setUnassignAccountLoading] = useState(false);
  const [reassignMode, setReassignMode] = useState(false);
  const [reassignEmployeeId, setReassignEmployeeId] = useState('');
  const [reassignEmployees, setReassignEmployees] = useState([]);
  const [reassignSearch, setReassignSearch] = useState('');
  // Vincular celular + Línea Telefónica ya asignados por separado
  // (2026-08-04) — pedido explícito del usuario: la opción de "asignar
  // pareja" solo aparecía al momento de crear la asignación; si ya se
  // habían asignado cada uno por su lado (caso real, María Itzel González:
  // celular y línea asignados en pasos distintos), no había forma de
  // ligarlos después para que la responsiva los junte.
  const [pairingFor, setPairingFor] = useState(null);
  const [pairingTarget, setPairingTarget] = useState('');
  const [pairingSaving, setPairingSaving] = useState(false);

  const accountApiBase = (kind) => (kind === 'erp' ? '/platform-accounts-erp' : kind === 'gmail' ? '/gmail-accounts' : '/platform-accounts');

  const load = async () => {
    const res = await api.get(`/employees/${id}`);
    setData(res.data);
  };

  // Histórico de activos — pedido explícito del usuario (2026-09-08): "un
  // histórico... que la persona a la que dimos de baja ahora quien tiene
  // asignado todo". Todo lo que este empleado tuvo asignado alguna vez, con
  // quién lo tiene ahora (si se reasignó) o su status actual.
  const [assetHistory, setAssetHistory] = useState([]);
  const loadHistory = async () => {
    try {
      const { data: h } = await api.get(`/employees/${id}/asset-history`);
      setAssetHistory(h);
    } catch { /* error transitorio: se omite la sección, no rompe la ficha */ }
  };

  const loadAccounts = async () => {
    if (currentUser.canManageGmailAccounts) {
      try {
        const { data: gmailData } = await api.get('/gmail-accounts');
        setGmailAccounts(gmailData.filter((a) => a.employee?._id === id));
      } catch { /* sin permiso o error transitorio: se omite la sección */ }
    }
    if (currentUser.canManagePlatformAccounts) {
      try {
        const { data: platData } = await api.get('/platform-accounts');
        setPlatformAccounts(platData.filter((a) => a.employee?._id === id));
      } catch { /* sin permiso o error transitorio: se omite la sección */ }
    }
    if (currentUser.canManagePlatformAccountsErp) {
      try {
        const { data: erpData } = await api.get('/platform-accounts-erp');
        setErpAccounts(erpData.filter((a) => a.employee?._id === id));
      } catch { /* sin permiso o error transitorio: se omite la sección */ }
    }
  };

  useEffect(() => { load(); loadAccounts(); loadHistory(); }, [id]);

  const pairCandidatesFor = (assignment) => {
    if (!assignment || !data) return [];
    const wantType = assignment.asset.type === 'celular' ? 'linea_telefonica'
      : assignment.asset.type === 'linea_telefonica' ? 'celular' : null;
    if (!wantType) return [];
    return data.assignments.filter((a) =>
      a.asset.type === wantType && a._id !== assignment._id
      && (!a.pairedAssignment || a.pairedAssignment === assignment._id)
    );
  };

  const handleSavePairing = async () => {
    setPairingSaving(true);
    try {
      await api.put(`/assignments/${pairingFor._id}/pair`, { pairedAssignment: pairingTarget || null });
      await load();
      setPairingFor(null);
    } catch (err) {
      alert(err.response?.data?.message || 'No se pudo vincular');
    } finally {
      setPairingSaving(false);
    }
  };

  const togglePw = (accId) => {
    setVisiblePw((prev) => {
      const next = new Set(prev);
      next.has(accId) ? next.delete(accId) : next.add(accId);
      return next;
    });
  };

  const copyPw = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      alert('No se pudo copiar automáticamente. Cópialo manualmente.');
    }
  };

  const openAssignAccount = async (kind = 'platform') => {
    setAssignAccountKind(kind);
    setShowAssignAccount(true);
    try {
      const { data: platData } = await api.get(accountApiBase(kind));
      setAvailableAccounts(platData.filter((a) => !a.employee));
    } catch {
      setAvailableAccounts([]);
    }
  };

  const handleAssignAccount = async (accountId) => {
    setAssignAccountSaving(true);
    try {
      await api.put(`${accountApiBase(assignAccountKind)}/${accountId}`, { employeeId: id });
      setShowAssignAccount(false);
      loadAccounts();
    } catch (err) {
      alert(err.response?.data?.message || 'Error al asignar');
    } finally {
      setAssignAccountSaving(false);
    }
  };

  const openUnassignAccount = (account, kind = 'platform') => {
    setConfirmUnassignAccount({ ...account, _kind: kind });
    setReassignMode(false);
    setReassignEmployeeId('');
    setReassignSearch('');
  };

  const openReassignMode = async () => {
    setReassignMode(true);
    setReassignSearch('');
    if (reassignEmployees.length === 0) {
      const { data: empData } = await api.get('/employees');
      setReassignEmployees(empData.filter((e) => e.active && e._id !== id));
    }
  };

  const selectedReassignEmployee = reassignEmployees.find((e) => e._id === reassignEmployeeId) || null;
  const filteredReassignEmps = reassignEmployees.filter((e) => {
    const q = reassignSearch.toLowerCase();
    return (
      e.name.toLowerCase().includes(q) ||
      e.employeeId.toLowerCase().includes(q) ||
      e.department?.toLowerCase().includes(q)
    );
  }).slice(0, 8);

  const confirmUnassignPlatformAccount = async () => {
    if (!confirmUnassignAccount) return;
    if (reassignMode && !reassignEmployeeId) return;
    setUnassignAccountLoading(true);
    try {
      const payload = reassignMode ? { employeeId: reassignEmployeeId } : { unassign: true };
      await api.put(`${accountApiBase(confirmUnassignAccount._kind)}/${confirmUnassignAccount._id}`, payload);
      setConfirmUnassignAccount(null);
      loadAccounts();
    } catch (err) {
      alert(err.response?.data?.message || 'Error al procesar');
    } finally {
      setUnassignAccountLoading(false);
    }
  };

  const handleReturn = async (assignmentId) => {
    if (!confirm('¿Regresar este activo?')) return;
    await api.delete(`/assignments/${assignmentId}`);
    load();
  };

  const downloadResponsiva = async (assetId = null, legacy = false) => {
    const path = legacy ? `/responsiva/${id}/legacy` : `/responsiva/${id}`;
    const params = assetId ? `?assetId=${assetId}` : '';
    const resp = await api.get(`${path}${params}`, { responseType: 'blob' });
    const blob = new Blob([resp.data], { type: 'application/pdf' });
    const suffix = assetId ? `_${assetId.slice(-6)}` : '_TODOS';
    const fileName = `Responsiva_${data.employee.employeeId}_${data.employee.name.replace(/\s+/g, '_')}${suffix}${legacy ? '_Anterior' : ''}`;
    showPdf(blob, fileName);
  };

  const handleGenerateResponsiva = async () => {
    setGeneratingPdf('all');
    try {
      await downloadResponsiva(null);
    } catch {
      alert('No se pudo generar la responsiva. Intenta de nuevo.');
    } finally {
      setGeneratingPdf(false);
    }
  };

  const handleGenerateSingle = async (assetId, legacy = false) => {
    setFormatChoiceAsset(null);
    setGeneratingPdf(assetId);
    try {
      await downloadResponsiva(assetId, legacy);
    } catch (err) {
      alert(err.response?.data?.message || 'No se pudo generar la responsiva. Intenta de nuevo.');
    } finally {
      setGeneratingPdf(false);
    }
  };

  if (!data) return <p style={{ padding: '2rem', color: 'var(--text-muted)' }}>Cargando...</p>;

  const { employee, assignments } = data;

  return (
    <div>
      <button className={pageStyles.btnBack} onClick={() => navigate('/employees')}>← Volver</button>

      <div className={pageStyles.detailHeader}>
        <div>
          <h1 className={pageStyles.title}>{employee.name}</h1>
          <p className={pageStyles.subtitle}>
            No. <strong>{employee.employeeId}</strong>
            {employee.businessName && ` · ${employee.businessName}`}
            {employee.office       && ` · ${employee.office}`}
            {employee.position     && ` · ${employee.position}`}
            {employee.area         && ` · ${employee.area}`}
            {employee.department   && ` · ${employee.department}`}
          </p>
          {(employee.corporateEmails?.length > 0) && (
            <p className={pageStyles.subtitle}>
              <Icon e="📧" /> {employee.corporateEmails.join(' · ')}
            </p>
          )}
          {(employee.gmailAccounts?.length > 0) && (
            <p className={pageStyles.subtitle}>
              <Icon e="📨" /> {employee.gmailAccounts.join(' · ')}
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button
            className={pageStyles.btnSecondary}
            onClick={handleGenerateResponsiva}
            disabled={generatingPdf !== false}
          >
            {generatingPdf === 'all' ? 'Generando...' : 'Responsiva completa'}
          </button>
          <button className={pageStyles.btnPrimary} onClick={() => setShowAssign(true)}>
            + Asignar activo
          </button>
        </div>
      </div>

      <h2 className={pageStyles.sectionTitle}>Activos asignados ({assignments.length})</h2>

      {assignments.length === 0 ? (
        <p className={pageStyles.empty}>Este empleado no tiene activos asignados.</p>
      ) : (
        <div className={pageStyles.tableWrap}>
          <table className={pageStyles.table}>
            <thead>
              <tr>
                <th>Tipo</th>
                <th>Marca / Modelo</th>
                <th>No. Serie</th>
                <th>Etiqueta</th>
                <th>Fecha asignación</th>
                <th>Notas</th>
                <th>Acción</th>
              </tr>
            </thead>
            <tbody>
              {assignments.map((a) => (
                <tr key={a._id}>
                  <td>
                    <span className={pageStyles.typeBadge}>
                      <Icon e={TYPE_ICONS[a.asset.type]} /> {ASSET_TYPE_LABELS[a.asset.type] || a.asset.type}
                    </span>
                  </td>
                  <td><strong>{a.asset.brand}</strong> {a.asset.model}</td>
                  <td><code>{a.asset.serialNumber || '—'}</code></td>
                  <td>{a.asset.inventoryTag || '—'}</td>
                  <td>{new Date(a.assignedDate).toLocaleDateString('es-MX')}</td>
                  <td>{a.notes || '—'}</td>
                  <td>
                    <div className={pageStyles.actions}>
                      <button className={pageStyles.btnEdit} onClick={() => setEditingAssignment(a)}>
                        Editar
                      </button>
                      <button
                        className={pageStyles.btnResponsiva}
                        onClick={() => setFormatChoiceAsset(a.asset)}
                        disabled={generatingPdf !== false}
                        title="Generar responsiva de este activo"
                      >
                        {generatingPdf === a.asset._id ? '...' : 'Responsiva'}
                      </button>
                      {['celular', 'linea_telefonica'].includes(a.asset.type) && (
                        <button
                          className={pageStyles.btnEdit}
                          onClick={() => { setPairingFor(a); setPairingTarget(a.pairedAssignment || ''); }}
                          title="Vincular con su celular/línea pareja, para que la responsiva los muestre juntos"
                        >
                          {a.pairedAssignment ? <><Icon e="🔗" /> Vinculado</> : <><Icon e="🔗" /> Vincular</>}
                        </button>
                      )}
                      {(currentUser.role === 'admin' || currentUser.canManageAssignments) && (
                        <button className={pageStyles.btnDelete} onClick={() => handleReturn(a._id)}>
                          Regresar
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {assetHistory.length > 0 && (
        <>
          <h2 className={pageStyles.sectionTitle} style={{ marginTop: '2rem' }}>
            <Icon e="📜" /> Histórico de activos ({assetHistory.length})
          </h2>
          <p className={pageStyles.empty} style={{ padding: '0 0 0.75rem', textAlign: 'left' }}>
            Todo lo que este empleado tuvo asignado alguna vez y ya se devolvió/liberó — con quién lo tiene ahora, si se reasignó.
          </p>
          <div className={pageStyles.tableWrap}>
            <table className={pageStyles.table}>
              <thead>
                <tr>
                  <th>Tipo</th>
                  <th>Marca / Modelo</th>
                  <th>Asignado</th>
                  <th>Devuelto</th>
                  <th>Ahora lo tiene</th>
                </tr>
              </thead>
              <tbody>
                {assetHistory.map((h) => (
                  <tr key={h._id}>
                    <td>
                      <span className={pageStyles.typeBadge}>
                        <Icon e={TYPE_ICONS[h.asset.type]} /> {ASSET_TYPE_LABELS[h.asset.type] || h.asset.type}
                      </span>
                    </td>
                    <td><strong>{h.asset.brand}</strong> {h.asset.model}</td>
                    <td>{new Date(h.assignedDate).toLocaleDateString('es-MX')}</td>
                    <td>{h.returnDate ? new Date(h.returnDate).toLocaleDateString('es-MX') : '—'}</td>
                    <td>
                      {h.currentHolders.length > 0
                        ? h.currentHolders.join(', ')
                        : <span style={{ opacity: 0.6 }}>Nadie — {h.currentStatus === 'disponible' ? 'disponible en stock' : h.currentStatus}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {(currentUser.canManageGmailAccounts || currentUser.canManagePlatformAccounts || currentUser.canManagePlatformAccountsErp) && (
        <>
          <div className={pageStyles.header} style={{ marginTop: '2rem' }}>
            <h2 className={pageStyles.sectionTitle} style={{ margin: 0 }}>Cuentas</h2>
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
              {currentUser.canManagePlatformAccounts && (
                <button className={pageStyles.btnPrimary} onClick={() => openAssignAccount('platform')}>
                  + Asignar cuenta de plataforma
                </button>
              )}
              {currentUser.canManagePlatformAccountsErp && (
                <button className={pageStyles.btnPrimary} onClick={() => openAssignAccount('erp')}>
                  + Asignar cuenta ERP
                </button>
              )}
            </div>
          </div>

          {currentUser.canManageGmailAccounts && gmailAccounts.length > 0 && (
            <div className={pageStyles.tableWrap} style={{ marginBottom: '1rem' }}>
              <table className={pageStyles.table}>
                <thead>
                  <tr>
                    <th>Gmail</th>
                    <th>Contraseña</th>
                    <th>Estado</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {gmailAccounts.map((g) => (
                    <tr key={g._id}>
                      <td>{g.email}</td>
                      <td className={styles.passwordCell}>
                        <span className={styles.passwordText}>
                          {visiblePw.has(g._id) ? g.password : '•'.repeat(10)}
                        </span>
                        <button className={styles.iconBtn} title="Mostrar/ocultar" onClick={() => togglePw(g._id)}>
                          {visiblePw.has(g._id) ? <Icon e="🙈" /> : <Icon e="👁️" />}
                        </button>
                        <button aria-label="Copiar contraseña" className={styles.iconBtn} title="Copiar contraseña" onClick={() => copyPw(g.password)}><Icon e="📋" /></button>
                      </td>
                      <td>
                        <span className={pageStyles.statusBadge} style={{
                          color: g.status === 'activa' ? 'var(--c-green)' : 'var(--text-muted)',
                          background: g.status === 'activa' ? 'var(--tint-green)' : 'var(--surface-sunken)',
                        }}>
                          {g.status === 'activa' ? 'Activa' : 'Inactiva'}
                        </span>
                      </td>
                      <td>
                        <button className={pageStyles.btnEdit} onClick={() => openUnassignAccount(g, 'gmail')}>↩️ Desasignar</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {currentUser.canManagePlatformAccounts && (
            platformAccounts.length === 0 ? (
              <p className={pageStyles.empty}>Este empleado no tiene cuentas de plataformas asignadas.</p>
            ) : (
              <div className={pageStyles.tableWrap}>
                <table className={pageStyles.table}>
                  <thead>
                    <tr>
                      <th>Plataforma</th>
                      <th>Usuario / Correo</th>
                      <th>Contraseña</th>
                      <th>Estado</th>
                      <th>Acción</th>
                    </tr>
                  </thead>
                  <tbody>
                    {platformAccounts.map((a) => (
                      <tr key={a._id}>
                        <td><span className={pageStyles.typeBadge}>{a.platform}</span></td>
                        <td>{a.username}</td>
                        <td className={styles.passwordCell}>
                          <span className={styles.passwordText}>
                            {visiblePw.has(a._id) ? a.password : '•'.repeat(10)}
                          </span>
                          <button className={styles.iconBtn} title="Mostrar/ocultar" onClick={() => togglePw(a._id)}>
                            {visiblePw.has(a._id) ? <Icon e="🙈" /> : <Icon e="👁️" />}
                          </button>
                          <button aria-label="Copiar contraseña" className={styles.iconBtn} title="Copiar contraseña" onClick={() => copyPw(a.password)}><Icon e="📋" /></button>
                        </td>
                        <td>
                          <span className={pageStyles.statusBadge} style={{
                            color: a.status === 'activa' ? 'var(--c-green)' : 'var(--text-muted)',
                            background: a.status === 'activa' ? 'var(--tint-green)' : 'var(--surface-sunken)',
                          }}>
                            {a.status === 'activa' ? 'Activa' : 'Inactiva'}
                          </span>
                        </td>
                        <td>
                          <button className={pageStyles.btnEdit} onClick={() => openUnassignAccount(a, 'platform')}>↩️ Desasignar</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {currentUser.canManagePlatformAccountsErp && erpAccounts.length > 0 && (
            <>
              <h3 className={pageStyles.sectionTitle} style={{ marginTop: '1.25rem', fontSize: '0.95rem' }}>Cuentas ERP</h3>
              <div className={pageStyles.tableWrap}>
                <table className={pageStyles.table}>
                  <thead>
                    <tr>
                      <th>Plataforma ERP</th>
                      <th>Usuario / Correo</th>
                      <th>Contraseña</th>
                      <th>Estado</th>
                      <th>Acción</th>
                    </tr>
                  </thead>
                  <tbody>
                    {erpAccounts.map((a) => (
                      <tr key={a._id}>
                        <td><span className={pageStyles.typeBadge}>{a.platform}</span></td>
                        <td>{a.username}</td>
                        <td className={styles.passwordCell}>
                          <span className={styles.passwordText}>
                            {visiblePw.has(a._id) ? a.password : '•'.repeat(10)}
                          </span>
                          <button className={styles.iconBtn} title="Mostrar/ocultar" onClick={() => togglePw(a._id)}>
                            {visiblePw.has(a._id) ? <Icon e="🙈" /> : <Icon e="👁️" />}
                          </button>
                          <button aria-label="Copiar contraseña" className={styles.iconBtn} title="Copiar contraseña" onClick={() => copyPw(a.password)}><Icon e="📋" /></button>
                        </td>
                        <td>
                          <span className={pageStyles.statusBadge} style={{
                            color: a.status === 'activa' ? 'var(--c-green)' : 'var(--text-muted)',
                            background: a.status === 'activa' ? 'var(--tint-green)' : 'var(--surface-sunken)',
                          }}>
                            {a.status === 'activa' ? 'Activa' : 'Inactiva'}
                          </span>
                        </td>
                        <td>
                          <button className={pageStyles.btnEdit} onClick={() => openUnassignAccount(a, 'erp')}>↩️ Desasignar</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {showAssign && (
        <AssignModal
          employee={employee}
          currentAssignments={data?.assignments || []}
          onClose={() => setShowAssign(false)}
          onDone={load}
        />
      )}

      {editingAssignment && (
        <EditAssignmentModal
          assignment={editingAssignment}
          onClose={() => setEditingAssignment(null)}
          onDone={load}
        />
      )}

      {pairingFor && (
        <div className={styles.overlay} onClick={() => setPairingFor(null)}>
          <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <div className={assetStyles.modalHeader}>
              <span className={assetStyles.modalIcon}><Icon e="🔗" /></span>
              <h2 className={assetStyles.modalTitle}>Vincular con...</h2>
              <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={() => setPairingFor(null)}><Icon e="✕" /></button>
            </div>
            <div className={assetStyles.form}>
              <p className={pageStyles.subtitle}>
                {pairingFor.asset.type === 'linea_telefonica'
                  ? `Elige el celular que va junto con la línea ${pairingFor.asset.specs?.lineNumber || ''}.`
                  : `Elige la línea telefónica que va junto con ${pairingFor.asset.brand} ${pairingFor.asset.model}.`}
                {' '}Solo afecta cómo se ve en la responsiva — no cambia nada de la devolución.
              </p>
              <select
                className={assetStyles.input}
                value={pairingTarget}
                onChange={(e) => setPairingTarget(e.target.value)}
              >
                <option value="">Sin vincular</option>
                {pairCandidatesFor(pairingFor).map((c) => (
                  <option key={c._id} value={c._id}>
                    {c.asset.type === 'linea_telefonica'
                      ? `${c.asset.specs?.lineNumber || 'Línea'} (${c.asset.specs?.carrier || 'sin operadora'})`
                      : `${c.asset.brand} ${c.asset.model}`}
                  </option>
                ))}
              </select>
              {pairCandidatesFor(pairingFor).length === 0 && !pairingFor.pairedAssignment && (
                <p className={pageStyles.subtitle}>
                  No hay {pairingFor.asset.type === 'linea_telefonica' ? 'celulares sin línea' : 'líneas telefónicas'} disponibles para vincular con este empleado.
                </p>
              )}
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '1rem' }}>
                <button className={pageStyles.btnSecondary} onClick={() => setPairingFor(null)}>Cancelar</button>
                <button className={pageStyles.btnPrimary} onClick={handleSavePairing} disabled={pairingSaving}>
                  {pairingSaving ? 'Guardando...' : 'Guardar'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showAssignAccount && (
        <AssignAccountModal
          title={assignAccountKind === 'erp' ? 'Asignar cuenta ERP' : 'Asignar cuenta de plataforma'}
          availableAccounts={availableAccounts}
          saving={assignAccountSaving}
          onClose={() => setShowAssignAccount(false)}
          onAssign={handleAssignAccount}
        />
      )}

      {confirmUnassignAccount && (
        <div className={styles.overlay} onClick={() => !unassignAccountLoading && setConfirmUnassignAccount(null)}>
          <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()}>
            <div className={assetStyles.modalHeader}>
              <h2 className={assetStyles.modalTitle}>↩️ Desasignar cuenta</h2>
              <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={() => setConfirmUnassignAccount(null)} disabled={unassignAccountLoading}><Icon e="✕" /></button>
            </div>

            <div className={assetStyles.form}>
              <p>
                <strong>{confirmUnassignAccount._kind === 'gmail' ? confirmUnassignAccount.email : `${confirmUnassignAccount.platform} · ${confirmUnassignAccount.username}`}</strong> dejará de estar asociada a <strong>{employee.name}</strong>.
              </p>
              <p>
                La contraseña guardada no cambia con ninguna de las dos opciones, a menos que la regeneres desde {confirmUnassignAccount._kind === 'gmail' ? 'Cuentas Gmail' : 'Cuentas de Plataformas'}.
              </p>

              {!reassignMode ? (
                <div className={assetStyles.modalActions} style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <button type="button" className={assetStyles.btnCancel} onClick={() => setConfirmUnassignAccount(null)} disabled={unassignAccountLoading}>
                    Cancelar
                  </button>
                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <button type="button" className={pageStyles.btnSecondary} onClick={openReassignMode} disabled={unassignAccountLoading}>
                      Asignar a otro empleado
                    </button>
                    <button type="button" className={pageStyles.btnDelete} onClick={confirmUnassignPlatformAccount} disabled={unassignAccountLoading}>
                      {unassignAccountLoading ? 'Procesando...' : 'Mandar a disponible'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className={assetStyles.field}>
                    <label>Nuevo empleado *</label>
                    {selectedReassignEmployee ? (
                      <div className={assetStyles.assignSelected}>
                        <div className={assetStyles.assignSelectedInfo}>
                          <span className={assetStyles.assignAvatar}>
                            {selectedReassignEmployee.name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()}
                          </span>
                          <div>
                            <p className={assetStyles.assignName}>{selectedReassignEmployee.name}</p>
                            <p className={assetStyles.assignSub}>
                              {selectedReassignEmployee.employeeId}
                              {selectedReassignEmployee.department && ` · ${selectedReassignEmployee.department}`}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          className={assetStyles.assignClear}
                          onClick={() => { setReassignEmployeeId(''); setReassignSearch(''); }}
                        >
                          Cambiar
                        </button>
                      </div>
                    ) : (
                      <div className={assetStyles.empSearchWrap}>
                        <input
                          className={assetStyles.empSearchInput}
                          placeholder="Buscar empleado por nombre, número..."
                          value={reassignSearch}
                          onChange={(e) => setReassignSearch(e.target.value)}
                          autoFocus
                        />
                        {reassignSearch && (
                          <div className={assetStyles.empDropdown}>
                            {filteredReassignEmps.length === 0 ? (
                              <p className={assetStyles.empEmpty}>Sin resultados</p>
                            ) : (
                              filteredReassignEmps.map((emp) => (
                                <button
                                  key={emp._id}
                                  type="button"
                                  className={assetStyles.empOption}
                                  onClick={() => { setReassignEmployeeId(emp._id); setReassignSearch(''); }}
                                >
                                  <span className={assetStyles.empOptionAvatar}>
                                    {emp.name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()}
                                  </span>
                                  <div>
                                    <p className={assetStyles.empOptionName}>{emp.name}</p>
                                    <p className={assetStyles.empOptionSub}>
                                      {emp.employeeId}
                                      {emp.department && ` · ${emp.department}`}
                                    </p>
                                  </div>
                                </button>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className={assetStyles.modalActions}>
                    <button type="button" className={assetStyles.btnCancel} onClick={() => setReassignMode(false)} disabled={unassignAccountLoading}>
                      Atrás
                    </button>
                    <button type="button" className={assetStyles.btnPrimary} onClick={confirmUnassignPlatformAccount} disabled={unassignAccountLoading || !reassignEmployeeId}>
                      {unassignAccountLoading ? 'Asignando...' : 'Confirmar asignación'}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {formatChoiceAsset && (
        <div className={styles.overlay} onClick={() => setFormatChoiceAsset(null)}>
          <div className={assetStyles.modal} onClick={(e) => e.stopPropagation()}>
            <div className={assetStyles.modalHeader}>
              <h2 className={assetStyles.modalTitle}><Icon e="📄" /> Generar Responsiva</h2>
              <button aria-label="Cerrar" className={assetStyles.closeBtn} onClick={() => setFormatChoiceAsset(null)}><Icon e="✕" /></button>
            </div>
            <div className={assetStyles.form}>
              <p>
                {formatChoiceAsset.brand} {formatChoiceAsset.model} — ¿con qué formato la generamos?
              </p>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                El anterior es el mismo que ya se usa hoy (Excel), mientras RH no autorice usar el nuevo.
              </p>
              <div className={assetStyles.modalActions} style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <button type="button" className={assetStyles.btnCancel} onClick={() => setFormatChoiceAsset(null)}>
                  Cancelar
                </button>
                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <button type="button" className={pageStyles.btnSecondary} onClick={() => handleGenerateSingle(formatChoiceAsset._id, true)}>
                    Formato anterior
                  </button>
                  <button type="button" className={assetStyles.btnPrimary} onClick={() => handleGenerateSingle(formatChoiceAsset._id, false)}>
                    Formato nuevo
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {pdf && <PdfViewerModal url={pdf.url} title={pdf.title} onClose={closePdf} />}
    </div>
  );
}
