import { useState, useMemo, useEffect, useRef } from "react";
import { collection, addDoc, updateDoc, deleteDoc, doc } from "firebase/firestore";
import { AiOutlineSetting } from "react-icons/ai";
import { db } from "../firebase";
import Modal from "./Modal";
import SearchableDropdown from "./SearchableDropdown";
import { parseQuickText } from "../utils/quickParse";

// === CONSTANTES ===
const START_HOUR = 9;
const LAST_SLOT = "21:00"; // último horario en el que puede empezar un turno
const WEEKDAY_NAMES = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];

// Turnos de 30 minutos, desde las 09:00 hasta el último horario
const TIME_SLOTS = (() => {
  const slots = [];
  for (let h = START_HOUR; h <= 23; h++) {
    for (const minutes of ["00", "30"]) {
      const slot = `${String(h).padStart(2, "0")}:${minutes}`;
      if (slot > LAST_SLOT) return slots;
      slots.push(slot);
    }
  }
  return slots;
})();

const STATUS_STYLES = {
  Confirmado: { cell: "bg-pink-200 text-pink-900 hover:bg-pink-300", chip: "bg-pink-200 text-pink-900" },
  Finalizado: { cell: "bg-green-200 text-green-900 hover:bg-green-300", chip: "bg-green-200 text-green-900" },
  Cancelado: { cell: "bg-red-300 text-red-950 font-semibold hover:bg-red-400", chip: "bg-red-300 text-red-950" },
};

// Tarjeta de turno (mismo formato que el historial de turnos del paciente)
const CARD_STYLES = {
  Finalizado: { bar: "border-l-green-500", chip: "bg-green-100 text-green-800" },
  Cancelado: { bar: "border-l-red-500", chip: "bg-red-100 text-red-800" },
  Confirmado: { bar: "border-l-pink-500", chip: "bg-pink-100 text-pink-800" },
};

const turnosRef = collection(db, "turnos");

// === WHATSAPP ===
const CLINIC_NAME = "Liset Herzog - Medicina Estética";
// Código de área del consultorio, sin 0 ni 15 (ej. "3464"). Se usa solo si el teléfono
// guardado no trae el código de área. Dejar vacío ("") si todos los teléfonos lo traen.
const DEFAULT_AREA_CODE = "";

// Convierte un teléfono argentino escrito de cualquier forma al formato que pide WhatsApp
// (549 + código de área + número, sin 0 ni 15). Devuelve null si no se puede armar.
const toWhatsAppNumber = (raw) => {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("00")) d = d.slice(2);

  if (d.startsWith("54")) {
    d = d.slice(2);
    if (d.startsWith("9")) d = d.slice(1);
  } else if (d.startsWith("0")) {
    d = d.slice(1);
  } else if (d.length === 11 && d.startsWith("9")) {
    d = d.slice(1);
  } else if (d.length > 10) {
    return d; // otro país: se asume que ya trae el código internacional
  }

  // Número local sin código de área: se completa con el del consultorio
  if (d.length < 10 && DEFAULT_AREA_CODE) {
    const a = DEFAULT_AREA_CODE.length;
    if (d.length === 10 - a) d = DEFAULT_AREA_CODE + d;
    else if (d.startsWith("15") && d.length === 12 - a) d = DEFAULT_AREA_CODE + d.slice(2);
  }

  // Con el 15 de celular (12 dígitos): se quita
  if (d.length === 12) {
    const areaLengths = d.startsWith("11") ? [2] : [3, 4];
    for (const a of areaLengths) {
      if (d.slice(a, a + 2) === "15") {
        d = d.slice(0, a) + d.slice(a + 2);
        break;
      }
    }
  }

  return d.length === 10 ? `549${d}` : null;
};

// Busca la ficha del paciente por el nombre que figura en el turno
const findPatient = (patients, name) => {
  const key = (name || "").trim().toLowerCase();
  return (patients || []).find((p) => (p.name || "").trim().toLowerCase() === key) || null;
};

// Momento exacto (en milisegundos) en que empieza un turno
const slotTime = (dateKey, time) => new Date(`${dateKey}T${time}:00`).getTime();

// "19/11 16:30" (hora de 24 horas)
const formatDayTime = (ms) => {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getDate()}/${d.getMonth() + 1} ${hh}:${mm}`;
};

// El recordatorio se puede enviar en cualquier momento, salvo que el turno ya haya pasado
const getReminderWindow = (appointment, now) =>
  slotTime(appointment.date, appointment.time) <= now
    ? { open: false, reason: "El turno ya pasó: no se puede enviar el recordatorio" }
    : { open: true };

// --- Mensaje editable ---
// Se guarda en este navegador; si no hay uno guardado, se usa el mensaje original.
const TEMPLATE_KEY = "agenda_lh_mensaje_recordatorio";

const DEFAULT_TEMPLATE = `Hola {paciente}, te escribimos de {clinica} por tu turno de {tratamiento}: {dia} a las {hora}.

📍 {lugar}
{direccion}
Cómo llegar: {mapa}

¿Nos confirmás que podés asistir? ¡Gracias!`;

// Datos que se pueden insertar en el mensaje: { nombre }
const PLACEHOLDERS = [
  { key: "paciente", label: "Paciente" },
  { key: "tratamiento", label: "Tratamiento" },
  { key: "dia", label: "Día" },
  { key: "hora", label: "Hora" },
  { key: "clinica", label: "Nombre del centro" },
  { key: "lugar", label: "Lugar" },
  { key: "direccion", label: "Dirección" },
  { key: "mapa", label: "Link de Maps" },
];

// Mensaje de confirmación: se ofrece apenas se agenda un turno
const CONFIRM_TEMPLATE_KEY = "agenda_lh_mensaje_confirmacion";

const DEFAULT_CONFIRM_TEMPLATE = `Hola {paciente}, te confirmamos tu turno de {tratamiento}: {dia} a las {hora}.

📍 {lugar}
{direccion}
Cómo llegar: {mapa}

¡Te esperamos!`;

// Secciones de la ventana de configuración (para sumar más en el futuro)
const SETTINGS_TABS = [
  { id: "message", label: "Recordatorio" },
  { id: "confirmation", label: "Confirmación" },
  { id: "places", label: "Lugares" },
];

const loadTemplate = (key, fallback) => {
  try {
    return localStorage.getItem(key) || fallback;
  } catch (error) {
    return fallback;
  }
};

// Último consultorio usado (se propone al agendar)
const LAST_CONSULTORIO_KEY = "agenda_lh_ultimo_consultorio";
const readLastConsultorio = () => {
  try {
    return localStorage.getItem(LAST_CONSULTORIO_KEY) || "";
  } catch (error) {
    return "";
  }
};
const saveLastConsultorio = (name) => {
  try {
    localStorage.setItem(LAST_CONSULTORIO_KEY, name);
  } catch (error) {
    // Si no se puede guardar, simplemente no se recuerda
  }
};

// Turno rápido
const EMPTY_QUICK = { patientName: "", newPatient: false, newPhone: "", treatment: "", consultorio: "", date: "", time: "" };
const EMPTY_HINTS = { patientCandidates: [], treatmentCandidates: [], adjusted: false, patientQuery: "" };

// Dirección completa: calle y número, ciudad y provincia (solo lo que esté cargado)
const buildAddress = (place) =>
  [place?.address, place?.city, place?.province]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(", ");

// Link de Google Maps: el que se haya pegado, o uno armado con la dirección
const buildMapsUrl = (place) => {
  const custom = String(place?.mapsUrl || "").trim();
  if (custom) return custom;
  const address = buildAddress(place);
  return address
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${address}, Argentina`)}`
    : "";
};

// Reemplaza los {datos} del mensaje. Si una línea solo tiene datos que no están cargados
// (por ejemplo, la dirección de un consultorio sin dirección), esa línea se omite.
const buildMessage = (template, appointment, consultorios) => {
  const consultorioName = (appointment.consultorio || "").trim().toLowerCase();
  const place = (consultorios || []).find((c) => (c.name || "").trim().toLowerCase() === consultorioName);

  const values = {
    paciente: appointment.patientName || "",
    tratamiento: appointment.treatment || "",
    dia: new Date(appointment.date + "T00:00:00").toLocaleDateString("es-AR", {
      weekday: "long",
      day: "numeric",
      month: "long",
    }),
    hora: appointment.time || "",
    clinica: CLINIC_NAME,
    lugar: (place && place.name) || appointment.consultorio || "",
    direccion: buildAddress(place),
    mapa: buildMapsUrl(place),
  };

  const lines = template.split("\n").map((line) => {
    let hasData = false;
    let anyFilled = false;
    const out = line.replace(/\{(\w+)\}/g, (match, key) => {
      if (!(key in values)) return match; // dato desconocido: se deja tal cual para que se note
      hasData = true;
      if (values[key]) anyFilled = true;
      return values[key];
    });
    return hasData && !anyFilled ? null : out;
  });

  return lines.filter((l) => l !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

// Arma el link de WhatsApp para un turno (o indica qué falta)
const getWhatsApp = (appointment, patients, template, consultorios) => {
  const patient = findPatient(patients, appointment.patientName);
  if (!patient) return { error: "No se encontró la ficha de este paciente en Pacientes" };

  const phone = String(patient.phone || "").trim();
  if (!phone) return { patient, needsPhone: true, error: "Este paciente no tiene teléfono guardado" };

  const number = toWhatsAppNumber(phone);
  if (!number) {
    return { patient, needsPhone: true, error: `El teléfono guardado (${phone}) está incompleto: falta el código de área` };
  }

  const text = buildMessage(template, appointment, consultorios);
  return { patient, url: `https://wa.me/${number}?text=${encodeURIComponent(text)}` };
};

// === HELPERS ===
// Fecha local en formato YYYY-MM-DD (sin pasar por UTC)
const toDateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

// Lunes de la semana de la fecha dada
const getStartOfWeek = (date) => {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d;
};

const formatDate = (key) => (key ? new Date(key + "T00:00:00").toLocaleDateString("es-AR") : "");

// Evita guardar el campo "id" dentro del documento de Firestore
const withoutId = ({ id, ...rest }) => rest;

const isComplete = (a) => Boolean(a.patientName && a.consultorio && a.treatment);

const Agenda = ({ patients, turnos = [], consultorios, treatments }) => {
  // === ESTADOS ===
  const [currentWeekStart, setCurrentWeekStart] = useState(() => getStartOfWeek(new Date()));
  const [appointmentModalOpen, setAppointmentModalOpen] = useState(false);
  const [newAppointment, setNewAppointment] = useState({});
  const [selectedAppointmentDetails, setSelectedAppointmentDetails] = useState(null);
  const [editingAppointmentDocId, setEditingAppointmentDocId] = useState(null);
  const [isFinishing, setIsFinishing] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [isReassigning, setIsReassigning] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [isRescheduling, setIsRescheduling] = useState(false);
  const [newDate, setNewDate] = useState("");
  const [newTime, setNewTime] = useState("");
  const [saving, setSaving] = useState(false);

  // Hora actual, se actualiza cada minuto para que los avisos y horarios no queden desactualizados
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60 * 1000);
    return () => clearInterval(id);
  }, []);

  // Arrastrar y soltar turnos
  const [draggingId, setDraggingId] = useState(null);
  const [moveConfirm, setMoveConfirm] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);

  // Teléfonos que se están escribiendo desde la ventana del turno (por turno)
  const [phoneDrafts, setPhoneDrafts] = useState({});

  // Mensaje del recordatorio (editable) y datos de los lugares
  const [template, setTemplate] = useState(() => loadTemplate(TEMPLATE_KEY, DEFAULT_TEMPLATE));
  const [confirmTemplate, setConfirmTemplate] = useState(() => loadTemplate(CONFIRM_TEMPLATE_KEY, DEFAULT_CONFIRM_TEMPLATE));
  const [confirmDraft, setConfirmDraft] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState("message");
  const [templateDraft, setTemplateDraft] = useState("");
  const templateRef = useRef(null);

  // Turno rápido y confirmación al agendar
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickText, setQuickText] = useState("");
  const [quick, setQuick] = useState(EMPTY_QUICK);
  const [quickManual, setQuickManual] = useState({});
  const [quickHints, setQuickHints] = useState(EMPTY_HINTS);
  const [savedInfo, setSavedInfo] = useState(null);
  const [savedPhoneDraft, setSavedPhoneDraft] = useState("");

  const [dailyModalOpen, setDailyModalOpen] = useState(false);
  const [selectedDayForModal, setSelectedDayForModal] = useState(null);

  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [appointmentToDelete, setAppointmentToDelete] = useState(null);

  // === DATOS DERIVADOS ===
  const weekDates = useMemo(
    () =>
      Array.from({ length: 6 }, (_, i) => {
        const d = new Date(currentWeekStart);
        d.setDate(d.getDate() + i);
        return d;
      }),
    [currentWeekStart]
  );

  // Un turno por celda (fecha + hora), armado una sola vez por cambio de datos
  const turnosBySlot = useMemo(() => {
    const map = new Map();
    turnos.forEach((t) => {
      const key = `${t.date}|${t.time}`;
      if (!map.has(key)) map.set(key, t);
    });
    return map;
  }, [turnos]);

  // Horarios libres del día elegido para reprogramar (la agenda no atiende los domingos)
  const isSundayChosen = Boolean(newDate) && new Date(newDate + "T00:00:00").getDay() === 0;
  const availableTimes = useMemo(() => {
    if (!isRescheduling || !newDate || isSundayChosen) return [];
    return TIME_SLOTS.filter((t) => !turnosBySlot.has(`${newDate}|${t}`) && slotTime(newDate, t) > now);
  }, [isRescheduling, newDate, isSundayChosen, turnosBySlot, now]);

  const dailyAppointments = useMemo(() => {
    if (!selectedDayForModal) return [];
    const key = toDateKey(selectedDayForModal);
    return turnos
      .filter((a) => a.date === key)
      .sort((a, b) => (a.time || "").localeCompare(b.time || ""));
  }, [turnos, selectedDayForModal]);

  const todayKey = toDateKey(new Date(now));
  const isCurrentWeek = toDateKey(currentWeekStart) === toDateKey(getStartOfWeek(new Date()));

  const weekLabel = (() => {
    const start = weekDates[0];
    const end = weekDates[5];
    const startMonth = start.toLocaleDateString("es-AR", { month: "long" });
    const endMonth = end.toLocaleDateString("es-AR", { month: "long" });
    return startMonth === endMonth
      ? `${start.getDate()} al ${end.getDate()} de ${endMonth}`
      : `${start.getDate()} de ${startMonth} al ${end.getDate()} de ${endMonth}`;
  })();

  const getAppointment = (day, time) => turnosBySlot.get(`${toDateKey(day)}|${time}`);

  // Próximo día de atención (el sábado, el lunes; si no, mañana)
  const daysToNextWorkDay = new Date().getDay() === 6 ? 2 : 1;
  const nextWorkDay = (() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + daysToNextWorkDay);
    return d;
  })();
  const nextWorkDayLabel = daysToNextWorkDay === 1 ? "mañana" : "el lunes";

  // Deja registrado que se abrió WhatsApp para avisar al paciente
  const markReminderSent = async (appointment) => {
    try {
      await updateDoc(doc(db, "turnos", appointment.id), { reminderSentAt: Date.now() });
    } catch (error) {
      console.error("No se pudo registrar el aviso:", error);
    }
  };

  // Guarda en la ficha del paciente el teléfono escrito desde la ventana del turno
  const savePatientPhone = (appointment, patient) => {
    const phone = String(phoneDrafts[appointment.id] ?? patient.phone ?? "").trim();
    if (!toWhatsAppNumber(phone)) {
      alert("El teléfono no es válido. Escribí el código de área y el número, sin 0 ni 15.");
      return;
    }
    runAction(async () => {
      await updateDoc(doc(db, "pacientes", patient.id), { phone });
      setPhoneDrafts((prev) => {
        const next = { ...prev };
        delete next[appointment.id];
        return next;
      });
    });
  };

  // Botón de WhatsApp, o el motivo por el que no está disponible
  const renderWhatsApp = (appointment) => {
    const live = turnos.find((t) => t.id === appointment.id) || appointment;
    const sentAt = live.reminderSentAt;
    const sentInfo = sentAt ? (
      <span className="text-xs text-green-700">Enviado el {formatDayTime(sentAt)}</span>
    ) : null;

    // Turno que ya pasó: no se ofrece el envío (y no se muestra ninguna leyenda)
    const reminder = getReminderWindow(appointment, now);
    if (!reminder.open) return sentInfo;

    const { url, error, needsPhone, patient } = getWhatsApp(appointment, patients, template, consultorios);

    // Falta el teléfono: se pide acá mismo y se guarda en la ficha del paciente
    if (needsPhone) {
      const draft = phoneDrafts[appointment.id] ?? patient.phone ?? "";
      return (
        <div className="w-full">
          <p className="text-xs text-gray-600 mb-1">{error}</p>
          <div className="flex gap-2">
            <input
              type="tel"
              inputMode="tel"
              placeholder="Código de área y número"
              value={draft}
              onChange={(e) => setPhoneDrafts((prev) => ({ ...prev, [appointment.id]: e.target.value }))}
              className="border p-2 rounded flex-1 min-w-0 text-sm"
            />
            <button
              onClick={() => savePatientPhone(appointment, patient)}
              className="bg-pink-500 text-white px-3 py-2 rounded text-sm hover:bg-pink-600 transition"
            >
              Guardar teléfono
            </button>
          </div>
        </div>
      );
    }

    if (error) return <span className="text-xs text-gray-500">{error}</span>;

    return (
      <>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => markReminderSent(appointment)}
          className="inline-block bg-green-600 text-white px-3 py-2 rounded text-sm hover:bg-green-700 transition"
        >
          {sentAt ? "Enviar de nuevo" : "Enviar WhatsApp"}
        </a>
        {sentInfo}
      </>
    );
  };

  // === CONSULTORIO POR DEFECTO ===
  // Los turnos de un mismo día son siempre en el mismo consultorio
  const consultorioOfDay = (dateKey) => {
    const names = (consultorios || []).map((c) => c.name);
    const counts = new Map();
    turnos.forEach((t) => {
      if (t.date === dateKey && names.includes(t.consultorio)) counts.set(t.consultorio, (counts.get(t.consultorio) || 0) + 1);
    });
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  };

  // Se propone el consultorio de ese día; si no hay turnos, el último usado; si hay uno solo, ese
  const defaultConsultorioFor = (dateKey) => {
    const names = (consultorios || []).map((c) => c.name);
    const ofDay = consultorioOfDay(dateKey);
    if (ofDay) return ofDay;
    const last = readLastConsultorio();
    if (last && names.includes(last)) return last;
    return names.length === 1 ? names[0] : "";
  };

  // === TURNO RÁPIDO ===
  const openQuick = () => {
    setQuickText("");
    setQuick({ ...EMPTY_QUICK, consultorio: defaultConsultorioFor(todayKey) });
    setQuickManual({});
    setQuickHints(EMPTY_HINTS);
    setQuickOpen(true);
  };
  const closeQuick = () => setQuickOpen(false);

  // Al escribir o dictar, se completan los campos que ella no haya tocado a mano
  const onQuickText = (text) => {
    setQuickText(text);
    const r = parseQuickText(text, { now: new Date(now), patients, treatments });
    setQuickHints({
      patientCandidates: r.patientCandidates,
      treatmentCandidates: r.treatmentCandidates,
      adjusted: r.timeAdjusted,
      patientQuery: r.patientQuery,
    });
    setQuick((prev) => {
      const next = { ...prev };
      if (!quickManual.date) next.date = r.date;
      if (!quickManual.time) next.time = r.time;
      if (!quickManual.treatment) next.treatment = r.treatment ? r.treatment.name : "";
      if (!quickManual.patient) {
        next.patientName = r.patient ? r.patient.name : "";
        next.newPatient = false;
      }
      if (!quickManual.consultorio) next.consultorio = defaultConsultorioFor(next.date || todayKey);
      return next;
    });
  };

  // Cambio a mano de un campo: ya no se pisa con lo que se escriba arriba
  const setQuickField = (field, value, group = field) => {
    setQuickManual((m) => ({ ...m, [group]: true }));
    setQuick((prev) => {
      const next = { ...prev, [field]: value };
      if (field === "date" && !quickManual.consultorio) next.consultorio = defaultConsultorioFor(value || todayKey);
      return next;
    });
  };

  const startNewPatient = () => {
    setQuickManual((m) => ({ ...m, patient: true }));
    setQuick((prev) => ({ ...prev, newPatient: true, patientName: quickHints.patientQuery || "" }));
  };

  // Lo que impide o conviene revisar antes de agendar
  const quickIssues = (() => {
    const blocking = [];
    const soft = [];
    if (quick.date) {
      if (new Date(quick.date + "T00:00:00").getDay() === 0) blocking.push("Los domingos no hay agenda.");
      if (quick.date < todayKey) blocking.push("Esa fecha ya pasó.");
    }
    if (quick.time && !TIME_SLOTS.includes(quick.time)) {
      blocking.push(`Esa hora está fuera del horario de la agenda (${TIME_SLOTS[0]} a ${TIME_SLOTS[TIME_SLOTS.length - 1]}).`);
    }
    if (quick.date && quick.time && TIME_SLOTS.includes(quick.time)) {
      const busy = turnosBySlot.get(`${quick.date}|${quick.time}`);
      if (busy) blocking.push(`Ese horario ya está ocupado por ${busy.patientName}.`);
      else if (slotTime(quick.date, quick.time) <= now) blocking.push("Ese horario ya pasó.");
    }
    if (quickHints.adjusted && quick.time) soft.push(`Se ajustó la hora a ${quick.time} (los turnos son de 30 minutos).`);
    const dayCons = quick.date ? consultorioOfDay(quick.date) : "";
    if (dayCons && quick.consultorio && dayCons !== quick.consultorio) soft.push(`Ese día los turnos son en ${dayCons}.`);
    return { blocking, soft };
  })();

  const saveQuick = () => {
    const missing = [];
    if (!String(quick.patientName || "").trim()) missing.push("el paciente");
    if (!quick.treatment) missing.push("el tratamiento");
    if (!quick.consultorio) missing.push("el consultorio");
    if (!quick.date) missing.push("la fecha");
    if (!quick.time) missing.push("la hora");
    if (missing.length > 0) {
      alert(`Falta completar ${missing.join(", ")}.`);
      return;
    }
    if (quickIssues.blocking.length > 0) {
      alert(quickIssues.blocking[0]);
      return;
    }
    runAction(async () => {
      const typedName = quick.patientName.trim();
      let patient = findPatient(patients, typedName);
      let patientId = patient ? patient.id : null;
      let phone = patient ? patient.phone : "";
      // Paciente nuevo: se crea la ficha (si ya existía una con ese nombre, se usa esa)
      if (!patient) {
        phone = quick.newPhone.trim();
        const ref = await addDoc(collection(db, "pacientes"), { name: typedName, phone, email: "", photo: "" });
        patientId = ref.id;
      }
      const turno = {
        date: quick.date,
        time: quick.time,
        patientName: patient ? patient.name : typedName,
        consultorio: quick.consultorio,
        treatment: quick.treatment,
        status: "Confirmado",
        notes: "",
        photos: [],
      };
      const turnoRef = await addDoc(turnosRef, turno);
      saveLastConsultorio(turno.consultorio);
      setQuickOpen(false);
      openSaved({ id: turnoRef.id, ...turno }, patientId, phone);
    });
  };

  // === CONFIRMACIÓN AL AGENDAR ===
  const openSaved = (appointment, patientId, phone) => {
    setSavedInfo({ appointment, patientId: patientId || null, phone: String(phone || "").trim(), sentAt: null });
    setSavedPhoneDraft("");
  };

  const saveSavedPhone = () => {
    const phone = savedPhoneDraft.trim();
    if (!toWhatsAppNumber(phone)) {
      alert("El teléfono no es válido. Escribí el código de área y el número, sin 0 ni 15.");
      return;
    }
    runAction(async () => {
      if (savedInfo.patientId) await updateDoc(doc(db, "pacientes", savedInfo.patientId), { phone });
      setSavedInfo((prev) => ({ ...prev, phone }));
    });
  };

  // Deja registrado que se abrió WhatsApp con la confirmación
  const markConfirmationSent = () => {
    const id = savedInfo && savedInfo.appointment.id;
    setSavedInfo((prev) => ({ ...prev, sentAt: Date.now() }));
    if (id) {
      updateDoc(doc(db, "turnos", id), { confirmationSentAt: Date.now() }).catch((error) =>
        console.error("No se pudo registrar la confirmación:", error)
      );
    }
  };

  // === EDITOR DE LOS MENSAJES ===
  const isConfirmTab = settingsTab === "confirmation";
  const activeDraft = isConfirmTab ? confirmDraft : templateDraft;
  const setActiveDraft = isConfirmTab ? setConfirmDraft : setTemplateDraft;
  const activeDefault = isConfirmTab ? DEFAULT_CONFIRM_TEMPLATE : DEFAULT_TEMPLATE;

  const openSettings = () => {
    setTemplateDraft(template);
    setConfirmDraft(confirmTemplate);
    setSettingsTab("message");
    setSettingsOpen(true);
  };
  const closeSettings = () => setSettingsOpen(false);

  const saveTemplate = () => {
    const reminder = templateDraft.trim();
    const confirmation = confirmDraft.trim();
    if (!reminder || !confirmation) {
      alert("Los mensajes no pueden quedar vacíos.");
      return;
    }
    setTemplate(reminder);
    setConfirmTemplate(confirmation);
    try {
      localStorage.setItem(TEMPLATE_KEY, reminder);
      localStorage.setItem(CONFIRM_TEMPLATE_KEY, confirmation);
    } catch (error) {
      alert("No se pudieron guardar los mensajes en este navegador. Se van a usar hasta que cierres la app.");
    }
    closeSettings();
  };

  // Inserta un dato (ej. {paciente}) donde está el cursor
  const insertPlaceholder = (key) => {
    const token = `{${key}}`;
    const el = templateRef.current;
    if (!el) {
      setActiveDraft((prev) => prev + token);
      return;
    }
    const start = el.selectionStart ?? activeDraft.length;
    const end = el.selectionEnd ?? activeDraft.length;
    setActiveDraft(activeDraft.slice(0, start) + token + activeDraft.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  // Turno de ejemplo para la vista previa: el próximo confirmado, o uno inventado
  const sampleAppointment =
    turnos
      .filter((t) => t.status === "Confirmado" && slotTime(t.date, t.time) > now)
      .sort((a, b) => slotTime(a.date, a.time) - slotTime(b.date, b.time))[0] || {
      patientName: "María Pérez",
      treatment: "Tratamiento",
      date: toDateKey(new Date(now + 24 * 60 * 60 * 1000)),
      time: "10:00",
      consultorio: (consultorios && consultorios[0] && consultorios[0].name) || "",
    };

  // === ARRASTRAR Y SOLTAR ===
  // Un horario sirve como destino si está libre y todavía no pasó
  const canMoveTo = (dateKey, time) => !turnosBySlot.has(`${dateKey}|${time}`) && slotTime(dateKey, time) > now;

  const handleDropOnSlot = (day, time) => {
    const appointment = turnos.find((t) => t.id === draggingId);
    setDraggingId(null);
    setDropTarget(null);
    const dateKey = toDateKey(day);
    if (!appointment || !canMoveTo(dateKey, time)) return;

    const fmt = { weekday: "long", day: "numeric", month: "long" };
    setMoveConfirm({
      appointment,
      dateKey,
      time,
      from: `${new Date(appointment.date + "T00:00:00").toLocaleDateString("es-AR", fmt)} a las ${appointment.time}`,
      to: `${day.toLocaleDateString("es-AR", fmt)} a las ${time}`,
    });
  };

  const confirmMove = () => {
    if (!moveConfirm) return;
    const { appointment, dateKey, time } = moveConfirm;
    runAction(async () => {
      await updateDoc(doc(db, "turnos", appointment.id), { date: dateKey, time, reminderSentAt: null });
      setMoveConfirm(null);
    });
  };

  // === MODALES ===
  const closeModal = () => {
    setAppointmentModalOpen(false);
    setDailyModalOpen(false);
    setIsDeleteModalOpen(false);
    setSelectedAppointmentDetails(null);
    setNewAppointment({});
    setEditingAppointmentDocId(null);
    setIsFinishing(false);
    setIsCancelling(false);
    setIsReassigning(false);
    setIsEditing(false);
    setIsRescheduling(false);
    setNewDate("");
    setNewTime("");
    setCancelReason("");
    setAppointmentToDelete(null);
  };

  const handleSlotClick = (day, time) => {
    const existingAppointment = getAppointment(day, time);

    closeModal();

    if (existingAppointment) {
      setSelectedAppointmentDetails(existingAppointment);
      setNewAppointment({ ...existingAppointment });
      setEditingAppointmentDocId(existingAppointment.id);
      setCancelReason(existingAppointment.cancelReason || "");
    } else {
      setNewAppointment({
        date: toDateKey(day),
        time: time,
        patientName: "",
        consultorio: defaultConsultorioFor(toDateKey(day)),
        treatment: "",
        status: "Confirmado",
        notes: "",
        photos: [],
      });
      setSelectedAppointmentDetails(null);
      setEditingAppointmentDocId(null);
    }
    setAppointmentModalOpen(true);
  };

  const handleDayHeaderClick = (date) => {
    setSelectedDayForModal(date);
    setDailyModalOpen(true);
  };

  const confirmDeleteAppointment = (appointment) => {
    setAppointmentToDelete(appointment);
    setIsDeleteModalOpen(true);
  };

  // === ACCIONES CON FIREBASE ===
  // Evita dobles clics y avisa si algo falla (sin internet, permisos, etc.)
  const runAction = async (action) => {
    if (saving) return;
    setSaving(true);
    try {
      await action();
    } catch (error) {
      console.error("Error en la agenda:", error);
      alert("No se pudo completar la acción. Revisá tu conexión e intentá de nuevo.");
    } finally {
      setSaving(false);
    }
  };

  const handleAddAppointment = () => {
    if (!isComplete(newAppointment)) {
      alert("Completá paciente, consultorio y tratamiento.");
      return;
    }
    const taken = turnos.some(
      (a) =>
        a.date === newAppointment.date &&
        a.time === newAppointment.time &&
        a.consultorio === newAppointment.consultorio
    );
    if (taken) {
      alert("Ya existe un turno en esa fecha, hora y consultorio.");
      return;
    }
    runAction(async () => {
      const payload = { ...withoutId(newAppointment), status: "Confirmado" };
      const ref = await addDoc(turnosRef, payload);
      saveLastConsultorio(payload.consultorio);
      const patient = findPatient(patients, payload.patientName);
      closeModal();
      openSaved({ id: ref.id, ...payload }, patient ? patient.id : null, patient ? patient.phone : "");
    });
  };

  const handleUpdateAppointment = () => {
    if (!isComplete(newAppointment)) {
      alert("Completá paciente, consultorio y tratamiento.");
      return;
    }
    runAction(async () => {
      await updateDoc(doc(db, "turnos", editingAppointmentDocId), withoutId(newAppointment));
      closeModal();
    });
  };

  const handleCancelAppointment = () => {
    if (!cancelReason.trim()) {
      alert("Ingresá el motivo de cancelación.");
      return;
    }
    runAction(async () => {
      await updateDoc(doc(db, "turnos", editingAppointmentDocId), {
        ...withoutId(newAppointment),
        status: "Cancelado",
        cancelReason: cancelReason.trim(),
      });
      closeModal();
    });
  };

  const handleSaveFinishedTreatment = () => {
    runAction(async () => {
      await updateDoc(doc(db, "turnos", editingAppointmentDocId), {
        ...withoutId(newAppointment),
        status: "Finalizado",
      });
      closeModal();
    });
  };

  const handleReassignAppointment = () => {
    if (!isComplete(newAppointment)) {
      alert("Completá paciente, consultorio y tratamiento.");
      return;
    }
    runAction(async () => {
      await updateDoc(doc(db, "turnos", editingAppointmentDocId), {
        ...withoutId(newAppointment),
        status: "Confirmado",
        cancelReason: "",
        notes: "",
        photos: [],
      });
      closeModal();
    });
  };

  const handleRescheduleAppointment = () => {
    if (!newDate || !newTime) {
      alert("Elegí la nueva fecha y el nuevo horario.");
      return;
    }
    if (newDate < todayKey) {
      alert("No se puede reprogramar a una fecha pasada.");
      return;
    }
    if (slotTime(newDate, newTime) <= Date.now()) {
      alert("No se puede reprogramar a un horario que ya pasó.");
      return;
    }
    if (turnosBySlot.has(`${newDate}|${newTime}`)) {
      alert("Ese horario ya está ocupado.");
      return;
    }
    runAction(async () => {
      // Solo cambia fecha y hora; el resto del turno queda igual
      await updateDoc(doc(db, "turnos", editingAppointmentDocId), {
        date: newDate,
        time: newTime,
        reminderSentAt: null,
      });
      setCurrentWeekStart(getStartOfWeek(new Date(newDate + "T00:00:00")));
      closeModal();
    });
  };

  const handleConfirmDeleteAppointment = () => {
    if (!appointmentToDelete) return;
    runAction(async () => {
      await deleteDoc(doc(db, "turnos", appointmentToDelete.id));
      closeModal();
    });
  };

  // === NAVEGACIÓN DE SEMANAS ===
  const shiftWeek = (days) =>
    setCurrentWeekStart((prev) => {
      const d = new Date(prev);
      d.setDate(d.getDate() + days);
      return d;
    });
  const goToCurrentWeek = () => setCurrentWeekStart(getStartOfWeek(new Date()));

  // === LÓGICA DE RENDERIZADO DEL MODAL ===
  const isAdding = selectedAppointmentDetails === null && !isEditing;
  const isViewing =
    selectedAppointmentDetails !== null &&
    !isEditing &&
    !isFinishing &&
    !isCancelling &&
    !isReassigning &&
    !isRescheduling;
  const isCompleted = selectedAppointmentDetails && selectedAppointmentDetails.status === "Finalizado";
  const isCancelled = selectedAppointmentDetails && selectedAppointmentDetails.status === "Cancelado";

  const getModalTitle = () => {
    if (isAdding) return "Agendar nuevo turno";
    if (isFinishing) return "Finalizar tratamiento";
    if (isCancelling) return "Cancelar turno";
    if (isReassigning) return "Reasignar turno cancelado";
    if (isRescheduling) return "Reprogramar turno";
    if (isEditing) return "Editar turno";
    return "Detalles del turno";
  };

  const getModalActions = () => {
    let actions = [];
    const baseAction = { label: "Cerrar", onClick: closeModal, className: "bg-gray-300 text-gray-700 hover:bg-gray-400" };
    const deleteAction = {
      label: "Eliminar",
      onClick: () => {
        confirmDeleteAppointment(selectedAppointmentDetails);
        setAppointmentModalOpen(false);
      },
      className: "bg-red-50 text-red-700 border border-red-200 hover:bg-red-100",
    };

    if (isAdding) {
      actions = [baseAction, { label: "Agendar", onClick: handleAddAppointment }];
    } else if (isViewing) {
      if (!isCompleted && !isCancelled) {
        actions = [
          baseAction,
          { label: "Editar", onClick: () => setIsEditing(true), className: "bg-white text-gray-700 border border-gray-300 hover:bg-gray-50" },
          {
            label: "Reprogramar",
            onClick: () => {
              setNewDate(selectedAppointmentDetails.date);
              setNewTime("");
              setIsRescheduling(true);
            },
            className: "bg-white text-gray-700 border border-gray-300 hover:bg-gray-50",
          },
          { label: "Cancelar", onClick: () => setIsCancelling(true), className: "bg-red-50 text-red-700 border border-red-200 hover:bg-red-100" },
          deleteAction,
          { label: "Finalizar", onClick: () => setIsFinishing(true), className: "bg-pink-500 text-white hover:bg-pink-600" },
        ];
      } else if (isCompleted) {
        actions = [
          baseAction,
          { label: "Actualizar notas", onClick: () => setIsFinishing(true), className: "bg-pink-500 text-white hover:bg-pink-600" },
        ];
      } else if (isCancelled) {
        actions = [
          baseAction,
          { label: "Reasignar", onClick: () => setIsReassigning(true), className: "bg-white text-gray-700 border border-gray-300 hover:bg-gray-50" },
          deleteAction,
        ];
      }
    } else if (isEditing) {
      actions = [baseAction, { label: "Guardar cambios", onClick: handleUpdateAppointment }];
    } else if (isRescheduling) {
      actions = [baseAction, { label: "Reprogramar", onClick: handleRescheduleAppointment }];
    } else if (isReassigning) {
      actions = [baseAction, { label: "Reasignar", onClick: handleReassignAppointment }];
    } else if (isFinishing) {
      actions = [baseAction, { label: "Guardar", onClick: handleSaveFinishedTreatment }];
    } else if (isCancelling) {
      actions = [baseAction, { label: "Confirmar cancelación", onClick: handleCancelAppointment, className: "bg-red-500 text-white hover:bg-red-600" }];
    }
    return actions;
  };

  return (
    <div className="pb-24">
      {/* Encabezado */}
      <div className="flex items-center justify-between gap-3 mb-2">
        <h2 className="text-2xl font-semibold text-pink-600">Agenda de turnos</h2>
        <button
          onClick={openSettings}
          aria-label="Configuración"
          title="Configuración"
          className="p-2 rounded-full text-pink-700 hover:bg-pink-100 transition-colors"
        >
          <AiOutlineSetting className="h-6 w-6" />
        </button>
      </div>

      {/* Referencias de color */}
      <div className="flex flex-wrap gap-3 text-xs text-gray-600 mb-4">
        {Object.entries(STATUS_STYLES).map(([status, style]) => (
          <span key={status} className="flex items-center gap-1">
            <span className={`inline-block w-3 h-3 rounded ${style.chip}`} />
            {status}
          </span>
        ))}
      </div>

      <button
        onClick={() => handleDayHeaderClick(nextWorkDay)}
        className="mb-4 w-full sm:w-auto bg-green-600 text-white px-4 py-2 rounded-md text-sm font-semibold hover:bg-green-700 transition-colors"
      >
        Recordatorios para {nextWorkDayLabel}
      </button>

      {/* Navegación de semanas */}
      <div className="flex items-center justify-between gap-2 mb-4 bg-white rounded-lg shadow-sm px-3 py-2">
        <button
          onClick={() => shiftWeek(-7)}
          aria-label="Semana anterior"
          className="bg-gray-200 w-9 h-9 rounded-full hover:bg-gray-300 transition-colors"
        >
          &lsaquo;
        </button>
        <div className="text-center">
          <h3 className="text-lg font-bold text-pink-800">Semana del {weekLabel}</h3>
          {!isCurrentWeek && (
            <button onClick={goToCurrentWeek} className="text-xs text-pink-600 underline hover:text-pink-800">
              Volver a esta semana
            </button>
          )}
        </div>
        <button
          onClick={() => shiftWeek(7)}
          aria-label="Semana siguiente"
          className="bg-gray-200 w-9 h-9 rounded-full hover:bg-gray-300 transition-colors"
        >
          &rsaquo;
        </button>
      </div>

      <p className="hidden md:block text-xs text-gray-500 mb-2">
        Con el mouse podés arrastrar un turno confirmado a otro horario libre, del mismo día o de otro día de esta semana.
      </p>

      {/* Grilla semanal */}
      <div className="isolate overflow-auto max-h-[70vh] rounded-lg shadow-sm bg-white">
        <table className="min-w-[760px] w-full divide-y divide-gray-200 table-fixed">
          <thead>
            <tr>
              <th className="w-16 px-3 py-2 text-left text-xs font-medium text-gray-500 sticky top-0 left-0 bg-pink-50 z-30">
                Hora
              </th>
              {weekDates.map((day, i) => {
                const isToday = toDateKey(day) === todayKey;
                return (
                  <th
                    key={i}
                    onClick={() => handleDayHeaderClick(day)}
                    title="Ver los turnos del día"
                    className={`px-3 py-2 text-center text-xs font-medium cursor-pointer transition-colors sticky top-0 z-20 ${
                      isToday ? "bg-pink-200 text-pink-900" : "bg-pink-50 text-gray-500 hover:bg-pink-100"
                    }`}
                  >
                    {WEEKDAY_NAMES[i]}
                    <br />
                    <span className="text-sm font-semibold">{day.getDate()}</span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {TIME_SLOTS.map((time) => (
              <tr key={time}>
                <td
                  className={`px-3 py-1 whitespace-nowrap text-sm sticky left-0 bg-white z-10 ${
                    time.endsWith(":30") ? "text-gray-400" : "text-gray-600 font-medium"
                  }`}
                >
                  {time}
                </td>
                {weekDates.map((day, di) => {
                  const dateKey = toDateKey(day);
                  const slotKey = `${dateKey}|${time}`;
                  const appointment = getAppointment(day, time);
                  const style = appointment ? STATUS_STYLES[appointment.status] || STATUS_STYLES.Confirmado : null;
                  const isPastSlot = slotTime(dateKey, time) <= now;
                  const canDrag = Boolean(appointment) && appointment.status === "Confirmado" && !saving;
                  const isValidTarget = Boolean(draggingId) && !appointment && !isPastSlot;

                  let cellClass = isPastSlot ? "bg-gray-50 hover:bg-gray-100" : "bg-gray-100 hover:bg-pink-50";
                  if (style) cellClass = style.cell;
                  if (isValidTarget) cellClass = "bg-green-50";
                  if (isValidTarget && dropTarget === slotKey) cellClass = "bg-pink-100 ring-2 ring-inset ring-pink-400";
                  if (appointment && appointment.id === draggingId) cellClass += " opacity-50";

                  return (
                    <td
                      key={di}
                      draggable={canDrag}
                      onDragStart={(e) => {
                        if (!canDrag) return;
                        e.dataTransfer.setData("text/plain", appointment.id);
                        e.dataTransfer.effectAllowed = "move";
                        setDraggingId(appointment.id);
                      }}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDropTarget(null);
                      }}
                      onDragOver={(e) => {
                        if (isValidTarget) {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          if (dropTarget !== slotKey) setDropTarget(slotKey);
                        } else if (dropTarget !== null) {
                          setDropTarget(null);
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (isValidTarget) handleDropOnSlot(day, time);
                      }}
                      className={`group h-11 px-2 py-0.5 text-xs text-center border cursor-pointer transition-colors ${cellClass}`}
                      onClick={() => handleSlotClick(day, time)}
                    >
                      {appointment ? (
                        <div className="leading-tight">
                          <p className="font-bold truncate">{appointment.patientName}</p>
                          <p className="truncate">{appointment.treatment}</p>
                          <p className="truncate opacity-75">{appointment.consultorio}</p>
                        </div>
                      ) : (
                        <span className="text-base text-pink-300 opacity-0 group-hover:opacity-100">+</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Modal principal */}
      <Modal isOpen={appointmentModalOpen} onClose={closeModal} title={getModalTitle()} actions={getModalActions()}>
        <div className="flex flex-col gap-4">
          {isViewing ? (
            <div>
              <p><strong>Paciente:</strong> {selectedAppointmentDetails.patientName}</p>
              <p><strong>Fecha:</strong> {formatDate(selectedAppointmentDetails.date)}</p>
              <p><strong>Hora:</strong> {selectedAppointmentDetails.time}</p>
              <p><strong>Consultorio:</strong> {selectedAppointmentDetails.consultorio}</p>
              <p><strong>Tratamiento:</strong> {selectedAppointmentDetails.treatment}</p>
              <p><strong>Estado:</strong> {selectedAppointmentDetails.status}</p>
              {selectedAppointmentDetails.status === "Cancelado" && (
                <p><strong>Motivo de cancelación:</strong> {selectedAppointmentDetails.cancelReason}</p>
              )}
              {selectedAppointmentDetails.notes && <p><strong>Notas:</strong> {selectedAppointmentDetails.notes}</p>}
              {selectedAppointmentDetails.status === "Confirmado" && (
                <div className="mt-3 flex flex-wrap items-center gap-2 empty:hidden">
                  {renderWhatsApp(selectedAppointmentDetails)}
                </div>
              )}
              {selectedAppointmentDetails.photos && selectedAppointmentDetails.photos.length > 0 && (
                <div className="flex flex-wrap gap-2 mt-2">
                  {selectedAppointmentDetails.photos.map((photo, i) => (
                    <img key={i} src={photo} alt={`tratamiento ${i}`} className="w-20 h-20 object-cover rounded" />
                  ))}
                </div>
              )}
            </div>
          ) : isRescheduling ? (
            <div className="flex flex-col gap-3">
              <p><strong>Paciente:</strong> {selectedAppointmentDetails?.patientName}</p>
              <p>
                <strong>Turno actual:</strong> {formatDate(selectedAppointmentDetails?.date)} a las{" "}
                {selectedAppointmentDetails?.time}
              </p>
              <div>
                <label htmlFor="nueva-fecha" className="block text-sm font-medium text-gray-700 mb-1">
                  Nueva fecha
                </label>
                <input
                  id="nueva-fecha"
                  type="date"
                  min={todayKey}
                  value={newDate}
                  onChange={(e) => {
                    setNewDate(e.target.value);
                    setNewTime("");
                  }}
                  className="border p-3 rounded w-full"
                />
              </div>
              <div>
                <label htmlFor="nuevo-horario" className="block text-sm font-medium text-gray-700 mb-1">
                  Nuevo horario
                </label>
                {!newDate ? (
                  <p className="text-sm text-gray-500">Elegí primero la fecha.</p>
                ) : isSundayChosen ? (
                  <p className="text-sm text-red-600">Los domingos no hay agenda. Elegí otro día.</p>
                ) : availableTimes.length === 0 ? (
                  <p className="text-sm text-gray-500">No hay horarios libres ese día.</p>
                ) : (
                  <select
                    id="nuevo-horario"
                    value={newTime}
                    onChange={(e) => setNewTime(e.target.value)}
                    className="border p-3 rounded w-full bg-white"
                  >
                    <option value="">Elegí un horario</option>
                    {availableTimes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          ) : (
            <div>
              <p><strong>Fecha:</strong> {formatDate(newAppointment.date)}</p>
              <p><strong>Hora:</strong> {newAppointment.time}</p>

              {/* Dropdown de Consultorios */}
              <div className="mb-4">
                <label className="block text-sm font-medium text-gray-700">Consultorio</label>
                <SearchableDropdown
                  options={consultorios}
                  placeholder="Buscar consultorio..."
                  onSelect={(selectedOption) => setNewAppointment({ ...newAppointment, consultorio: selectedOption.name })}
                  value={newAppointment.consultorio || ""}
                />
              </div>

              {/* Dropdown de Pacientes */}
              <div className="mb-4">
                <label className="block text-sm font-medium text-gray-700">Paciente</label>
                <SearchableDropdown
                  options={patients}
                  placeholder="Buscar paciente..."
                  onSelect={(selectedOption) => setNewAppointment({ ...newAppointment, patientName: selectedOption.name })}
                  value={newAppointment.patientName || ""}
                />
              </div>

              {/* Dropdown de Tratamientos */}
              <div className="mb-4">
                <label className="block text-sm font-medium text-gray-700">Tratamiento</label>
                <SearchableDropdown
                  options={treatments}
                  placeholder="Buscar tratamiento..."
                  onSelect={(selectedOption) => setNewAppointment({ ...newAppointment, treatment: selectedOption.name })}
                  value={newAppointment.treatment || ""}
                />
              </div>

              {isFinishing && (
                <>
                  <textarea
                    placeholder="Notas del tratamiento"
                    className="border p-3 rounded w-full mt-2"
                    value={newAppointment.notes || ""}
                    onChange={(e) => setNewAppointment({ ...newAppointment, notes: e.target.value })}
                  />
                  <label className="block text-sm font-medium text-gray-700">Subir fotos</label>
                  <input
                    type="file"
                    multiple
                    accept="image/*"
                    onChange={(e) => {
                      const files = Array.from(e.target.files);
                      files.forEach((file) => {
                        const reader = new FileReader();
                        reader.onloadend = () =>
                          setNewAppointment((prev) => ({ ...prev, photos: [...(prev.photos || []), reader.result] }));
                        reader.readAsDataURL(file);
                      });
                    }}
                    className="p-2 rounded w-full"
                  />
                  <div className="flex flex-wrap gap-2 mt-2">
                    {newAppointment.photos?.map((photo, i) => (
                      <img key={i} src={photo} alt={`tratamiento ${i}`} className="w-20 h-20 object-cover rounded" />
                    ))}
                  </div>
                </>
              )}

              {isCancelling && (
                <textarea
                  placeholder="Motivo de cancelación"
                  className="border p-3 rounded w-full mt-2"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                />
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* Modal diario */}
      <Modal
        isOpen={dailyModalOpen}
        onClose={closeModal}
        title={
          selectedDayForModal
            ? `Turnos del día ${selectedDayForModal.toLocaleDateString("es-AR", {
                weekday: "long",
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
              })}`
            : "Turnos del día"
        }
        actions={[{ label: "Cerrar", onClick: closeModal }]}
      >
        {dailyAppointments.length > 0 ? (
          <ul className="max-h-[60vh] overflow-y-auto space-y-3">
            {dailyAppointments.map((a) => {
              const card = CARD_STYLES[a.status] || CARD_STYLES.Confirmado;
              return (
                <li key={a.id} className={`p-3 rounded-xl border border-gray-200 border-l-4 bg-white ${card.bar}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold text-gray-800">
                        {a.time} &middot; {a.patientName}
                      </p>
                      <p className="text-sm text-gray-600">
                        {a.treatment}
                        {a.consultorio ? ` · ${a.consultorio}` : ""}
                      </p>
                    </div>
                    <span className={`shrink-0 px-2.5 py-0.5 rounded-full text-xs font-semibold ${card.chip}`}>
                      {a.status || "Confirmado"}
                    </span>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
                    {a.status === "Confirmado" && renderWhatsApp(a)}
                    {(a.status === "Confirmado" || a.status === "Cancelado") && (
                      <button
                        className="ml-auto bg-red-50 text-red-700 border border-red-200 px-3 py-1.5 rounded-lg text-sm font-medium hover:bg-red-100 transition"
                        onClick={() => {
                          confirmDeleteAppointment(a);
                          setDailyModalOpen(false);
                        }}
                      >
                        Eliminar
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p>No hay turnos agendados para este día.</p>
        )}
      </Modal>

      {/* Modal: turno rápido */}
      <Modal
        isOpen={quickOpen}
        onClose={closeQuick}
        title="Turno rápido"
        actions={[
          { label: "Cancelar", onClick: closeQuick, className: "bg-gray-300 text-gray-700 hover:bg-gray-400" },
          { label: "Agendar", onClick: saveQuick },
        ]}
      >
        <div className="flex flex-col gap-4">
          <div>
            <label htmlFor="quick-text" className="block text-sm font-medium text-gray-700 mb-1">
              Escribí o dictá el turno
            </label>
            <textarea
              id="quick-text"
              rows={2}
              value={quickText}
              onChange={(e) => onQuickText(e.target.value)}
              placeholder="Ej: Jimena Gonzales jueves 15:30 toxina"
              className="border p-3 rounded w-full"
            />
            <p className="text-xs text-gray-500 mt-1">
              Podés usar el micrófono del teclado. Abajo se completa solo: revisalo antes de agendar.
            </p>
          </div>

          <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="quick-date" className="block text-sm font-medium text-gray-700 mb-1">Fecha</label>
                <input
                  id="quick-date"
                  type="date"
                  min={todayKey}
                  value={quick.date}
                  onChange={(e) => setQuickField("date", e.target.value)}
                  className="border p-2 rounded w-full bg-white"
                />
              </div>
              <div>
                <label htmlFor="quick-time" className="block text-sm font-medium text-gray-700 mb-1">Hora</label>
                <select
                  id="quick-time"
                  value={TIME_SLOTS.includes(quick.time) ? quick.time : ""}
                  onChange={(e) => setQuickField("time", e.target.value)}
                  className="border p-2 rounded w-full bg-white"
                >
                  <option value="">Elegí</option>
                  {TIME_SLOTS.map((t) => {
                    const busy = Boolean(quick.date) && turnosBySlot.has(`${quick.date}|${t}`);
                    const past = Boolean(quick.date) && slotTime(quick.date, t) <= now;
                    return (
                      <option key={t} value={t} disabled={busy || past}>
                        {t}
                        {busy ? " · ocupado" : ""}
                      </option>
                    );
                  })}
                </select>
              </div>
            </div>
            {quick.date && (
              <p className="text-sm text-gray-600 -mt-1">
                {new Date(quick.date + "T00:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })}
              </p>
            )}

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Paciente</label>
              {quick.newPatient ? (
                <div className="flex flex-col gap-2">
                  <input
                    type="text"
                    aria-label="Nombre del paciente nuevo"
                    placeholder="Nombre y apellido"
                    value={quick.patientName}
                    onChange={(e) => setQuickField("patientName", e.target.value, "patient")}
                    className="border p-2 rounded w-full bg-white"
                  />
                  <input
                    type="tel"
                    inputMode="tel"
                    aria-label="Teléfono del paciente nuevo"
                    placeholder="Teléfono (código de área y número)"
                    value={quick.newPhone}
                    onChange={(e) => setQuick((prev) => ({ ...prev, newPhone: e.target.value }))}
                    className="border p-2 rounded w-full bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setQuick((prev) => ({ ...prev, newPatient: false, patientName: "" }))}
                    className="self-start text-xs text-pink-700 underline"
                  >
                    Elegir uno que ya existe
                  </button>
                </div>
              ) : (
                <>
                  <SearchableDropdown
                    options={patients}
                    placeholder="Buscar paciente..."
                    value={quick.patientName}
                    onSelect={(o) => setQuickField("patientName", o.name, "patient")}
                  />
                  {!quick.patientName && quickHints.patientCandidates.length > 0 && (
                    <div className="mt-2">
                      <p className="text-xs text-gray-500 mb-1">¿Es alguno de estos?</p>
                      <div className="flex flex-wrap gap-2">
                        {quickHints.patientCandidates.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => setQuickField("patientName", p.name, "patient")}
                            className="px-3 py-1 rounded-full bg-pink-100 text-pink-800 text-sm hover:bg-pink-200 transition"
                          >
                            {p.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {!quick.patientName && (
                    <button type="button" onClick={startNewPatient} className="mt-2 text-sm text-pink-700 underline">
                      {quickHints.patientQuery ? `+ Crear paciente nuevo "${quickHints.patientQuery}"` : "+ Paciente nuevo"}
                    </button>
                  )}
                </>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Tratamiento</label>
              <SearchableDropdown
                options={treatments}
                placeholder="Buscar tratamiento..."
                value={quick.treatment}
                onSelect={(o) => setQuickField("treatment", o.name)}
              />
              {!quick.treatment && quickHints.treatmentCandidates.length > 0 && (
                <div className="mt-2">
                  <p className="text-xs text-gray-500 mb-1">¿Cuál de estos?</p>
                  <div className="flex flex-wrap gap-2">
                    {quickHints.treatmentCandidates.map((tr) => (
                      <button
                        key={tr.id}
                        type="button"
                        onClick={() => setQuickField("treatment", tr.name)}
                        className="px-3 py-1 rounded-full bg-pink-100 text-pink-800 text-sm hover:bg-pink-200 transition"
                      >
                        {tr.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Consultorio</label>
              <SearchableDropdown
                options={consultorios}
                placeholder="Buscar consultorio..."
                value={quick.consultorio}
                onSelect={(o) => setQuickField("consultorio", o.name)}
              />
            </div>
          </div>

          {quickIssues.blocking.map((msg) => (
            <p key={msg} role="alert" className="text-sm rounded-lg bg-red-50 text-red-700 px-3 py-2">
              {msg}
            </p>
          ))}
          {quickIssues.soft.map((msg) => (
            <p key={msg} className="text-sm rounded-lg bg-yellow-50 text-yellow-800 px-3 py-2">
              {msg}
            </p>
          ))}
        </div>
      </Modal>

      {/* Modal: turno agendado y confirmación por WhatsApp */}
      <Modal
        isOpen={savedInfo !== null}
        onClose={() => setSavedInfo(null)}
        title="Turno agendado"
        actions={[
          { label: "Listo", onClick: () => setSavedInfo(null), className: "bg-gray-300 text-gray-700 hover:bg-gray-400" },
          {
            label: "Agendar otro",
            onClick: () => {
              setSavedInfo(null);
              openQuick();
            },
            className: "bg-white text-gray-700 border border-gray-300 hover:bg-gray-50",
          },
        ]}
      >
        {savedInfo && (
          <div className="flex flex-col gap-3">
            <div className={`p-3 rounded-xl border border-gray-200 border-l-4 bg-white ${CARD_STYLES.Confirmado.bar}`}>
              <p className="font-semibold text-gray-800">
                {savedInfo.appointment.time} &middot; {savedInfo.appointment.patientName}
              </p>
              <p className="text-sm text-gray-600">
                {new Date(savedInfo.appointment.date + "T00:00:00").toLocaleDateString("es-AR", {
                  weekday: "long",
                  day: "numeric",
                  month: "long",
                })}
              </p>
              <p className="text-sm text-gray-600">
                {savedInfo.appointment.treatment}
                {savedInfo.appointment.consultorio ? ` · ${savedInfo.appointment.consultorio}` : ""}
              </p>
            </div>

            {toWhatsAppNumber(savedInfo.phone) ? (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={`https://wa.me/${toWhatsAppNumber(savedInfo.phone)}?text=${encodeURIComponent(
                    buildMessage(confirmTemplate, savedInfo.appointment, consultorios)
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={markConfirmationSent}
                  className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-green-700 transition"
                >
                  {savedInfo.sentAt ? "Enviar de nuevo" : "Enviar confirmación por WhatsApp"}
                </a>
                {savedInfo.sentAt && <span className="text-xs text-green-700">Abierto en WhatsApp</span>}
              </div>
            ) : (
              <div>
                <p className="text-sm text-gray-600 mb-1">
                  {savedInfo.phone
                    ? `El teléfono guardado (${savedInfo.phone}) está incompleto: falta el código de área.`
                    : "Este paciente no tiene teléfono guardado."}{" "}
                  Cargalo para enviar la confirmación.
                </p>
                <div className="flex gap-2">
                  <input
                    type="tel"
                    inputMode="tel"
                    aria-label="Teléfono del paciente"
                    placeholder="Código de área y número"
                    value={savedPhoneDraft}
                    onChange={(e) => setSavedPhoneDraft(e.target.value)}
                    className="border p-2 rounded flex-1 min-w-0 text-sm"
                  />
                  <button
                    onClick={saveSavedPhone}
                    className="bg-pink-500 text-white px-3 py-2 rounded text-sm hover:bg-pink-600 transition"
                  >
                    Guardar teléfono
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Modal: configuración */}
      <Modal
        isOpen={settingsOpen}
        onClose={closeSettings}
        title="Configuración"
        actions={
          settingsTab !== "places"
            ? [
                { label: "Cerrar", onClick: closeSettings, className: "bg-gray-300 text-gray-700 hover:bg-gray-400" },
                {
                  label: "Restaurar original",
                  onClick: () => setActiveDraft(activeDefault),
                  className: "bg-white text-gray-700 border border-gray-300 hover:bg-gray-50",
                },
                { label: "Guardar mensajes", onClick: saveTemplate },
              ]
            : [{ label: "Cerrar", onClick: closeSettings, className: "bg-gray-300 text-gray-700 hover:bg-gray-400" }]
        }
      >
        <div role="tablist" className="flex bg-pink-50 rounded-lg p-1 gap-1 mb-4">
          {SETTINGS_TABS.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={settingsTab === tab.id}
              onClick={() => setSettingsTab(tab.id)}
              className={`flex-1 px-2 py-1.5 rounded-md text-sm transition-colors ${
                settingsTab === tab.id ? "bg-white shadow text-pink-700 font-semibold" : "text-gray-600"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {settingsTab !== "places" && (
          <div className="flex flex-col gap-4">
            <div>
              <label htmlFor="mensaje" className="block text-sm font-medium text-gray-700 mb-1">
                {isConfirmTab ? "Mensaje de confirmación (se ofrece al agendar el turno)" : "Mensaje de recordatorio (para el día anterior)"}
              </label>
              <textarea
                id="mensaje"
                ref={templateRef}
                rows={8}
                value={activeDraft}
                onChange={(e) => setActiveDraft(e.target.value)}
                className="border p-3 rounded w-full text-sm"
              />
              <p className="text-xs text-gray-500 mt-1 mb-2">
                Tocá un dato para insertarlo donde está el cursor. Se reemplaza por el del turno al enviar. Si una línea
                solo tiene datos que no están cargados (por ejemplo la dirección), esa línea no se envía.
              </p>
              <div className="flex flex-wrap gap-2">
                {PLACEHOLDERS.map((ph) => (
                  <button
                    key={ph.key}
                    type="button"
                    onClick={() => insertPlaceholder(ph.key)}
                    className="px-2 py-1 rounded-full bg-pink-100 text-pink-800 text-xs hover:bg-pink-200 transition"
                  >
                    {ph.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="block text-sm font-medium text-gray-700 mb-1">Vista previa</p>
              <div className="whitespace-pre-wrap break-words bg-green-50 border border-green-200 rounded p-3 text-sm">
                {buildMessage(activeDraft, sampleAppointment, consultorios)}
              </div>
              <p className="text-xs text-gray-500 mt-1">Con los datos de un turno real próximo, o de ejemplo si no hay.</p>
            </div>
          </div>
        )}

        {settingsTab === "places" && (
          <div>
            <p className="text-xs text-gray-500 mb-2">
              Se cargan en la pestaña Consultorios: dirección, localidad, provincia y, si querés, un link de Google Maps.
              El nombre del lugar es el nombre del consultorio.
            </p>
            {(!consultorios || consultorios.length === 0) && (
              <p className="text-sm text-gray-500">No hay consultorios cargados.</p>
            )}
            {(consultorios || []).map((c) => {
              const address = buildAddress(c);
              const mapsUrl = buildMapsUrl(c);
              return (
                <div key={c.id} className="border rounded p-3 mb-2 bg-gray-50 text-sm">
                  <p className="font-semibold text-pink-800">{c.name}</p>
                  <p className={address ? "text-gray-700" : "text-gray-500"}>{address || "Sin dirección cargada"}</p>
                  {mapsUrl && (
                    <a href={mapsUrl} target="_blank" rel="noopener noreferrer" className="text-pink-700 underline">
                      Probar ubicación en Maps
                    </a>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      {/* Modal: confirmar el movimiento de un turno arrastrado */}
      <Modal
        isOpen={moveConfirm !== null}
        onClose={() => setMoveConfirm(null)}
        title="Mover turno"
        actions={[
          { label: "Cancelar", onClick: () => setMoveConfirm(null), className: "bg-gray-300 text-gray-700 hover:bg-gray-400" },
          { label: "Mover", onClick: confirmMove },
        ]}
      >
        {moveConfirm && (
          <div className="space-y-1">
            <p>
              <strong>Paciente:</strong> {moveConfirm.appointment.patientName}
            </p>
            <p>
              <strong>De:</strong> {moveConfirm.from}
            </p>
            <p>
              <strong>A:</strong> {moveConfirm.to}
            </p>
          </div>
        )}
      </Modal>

      {/* Modal confirmar eliminar */}
      <Modal
        isOpen={isDeleteModalOpen}
        onClose={closeModal}
        title="Confirmar eliminación de turno"
        actions={[
          { label: "Cancelar", onClick: closeModal, className: "bg-gray-300 text-gray-700 hover:bg-gray-400" },
          { label: "Eliminar", onClick: handleConfirmDeleteAppointment, className: "bg-red-500 text-white hover:bg-red-600" },
        ]}
      >
        <p>¿Seguro que querés eliminar este turno? Esta acción no se puede deshacer.</p>
      </Modal>

      {/* Botón flotante: turno rápido */}
      <button
        onClick={openQuick}
        aria-label="Turno rápido"
        className="fixed right-4 z-30 flex items-center gap-2 bg-pink-500 text-white font-semibold rounded-full shadow-lg px-5 py-3 hover:bg-pink-600 transition"
        style={{ bottom: "calc(1.25rem + env(safe-area-inset-bottom, 0px))" }}
      >
        <span className="text-xl leading-none">+</span>
        <span>Turno rápido</span>
      </button>
    </div>
  );
};

export default Agenda;
