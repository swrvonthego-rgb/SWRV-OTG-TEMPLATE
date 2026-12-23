// ════════════════════════════════════════════════════════════
// modules/birdsong/phonation/config.ts
// Straw Phonation & Falsetto — copy, translation and links.
// Keep all text here so the component stays layout-only.
// ════════════════════════════════════════════════════════════

export type PhonationLang = 'en' | 'es' | 'fr' | 'pt';

export const PHONATION_LANGS: { id: PhonationLang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'es', label: 'Español' },
  { id: 'fr', label: 'Français' },
  { id: 'pt', label: 'Português' },
];

export const PHONATION_VIDEO_URL = 'https://www.youtube.com/watch?v=asDg7T-WT-0';

export const PHONATION_THEMES = ['luxe', 'cyberpunk', 'earth', 'street', 'sonic'] as const;
export type PhonationTheme = (typeof PHONATION_THEMES)[number];

export const PHONATION_DEFAULT_THEME: PhonationTheme = 'luxe';

export interface PhonationCopy {
  eyebrow: string;
  title: string;
  intro: string;
  where: { title: string; items: string[] };
  bubbles: { title: string; body: string };
  diagram: {
    title: string;
    layers: { name: string; note: string }[];
  };
  drill: { title: string; steps: string[] };
  video: string;
  tracker: {
    title: string;
    body: string;
    week: string;
    date: string;
    hold: string;
    note: string;
    add: string;
    empty: string;
    best: string;
    remove: string;
    saveError: string;
  };
}

export const PHONATION_COPY: Record<PhonationLang, PhonationCopy> = {
  en: {
    eyebrow: 'STRAW PHONATION & FALSETTO',
    title: 'Straw Phonation & Falsetto',
    intro: 'A gentle way to find the top of your voice without strain. Let the straw do the work.',
    where: {
      title: 'Where to sing from',
      items: [
        'Support from the ribs and low belly.',
        'Ribs stay wide.',
        'Vocal folds close gently. No squeezing.',
        'Feel the buzz up front, behind the nose and eyes.',
        'Never push from the neck.',
      ],
    },
    bubbles: {
      title: 'Straw in a cup of water',
      body: 'Put the straw in a cup of water. Small, even bubbles show steady air.',
    },
    diagram: {
      title: 'The four layers',
      layers: [
        { name: 'Belly and ribs', note: 'Support from the ribs and low belly. Ribs stay wide.' },
        { name: 'Vocal folds', note: 'Close gently. No squeezing.' },
        { name: 'Mouth and head', note: 'Buzz up front, behind the nose and eyes.' },
        { name: 'Straw in water', note: 'Small, even bubbles show steady air.' },
      ],
    },
    drill: {
      title: 'The drill',
      steps: [
        'Slide up on "oo" through the straw.',
        'Hold one high note with even bubbles.',
        'Take the straw out and sing the same note.',
      ],
    },
    video: "Watch Ingo Titze's straw demo",
    tracker: {
      title: 'Student tracker',
      body: 'Log the hold time each week. Watch it grow.',
      week: 'Week',
      date: 'Date',
      hold: 'Hold time (seconds)',
      note: 'Note (optional)',
      add: 'Add week',
      empty: 'No weeks logged yet.',
      best: 'Best hold',
      remove: 'Remove',
      saveError: 'Could not save on this device. Your entry is shown but not kept.',
    },
  },
  es: {
    eyebrow: 'FONACIÓN CON PAJILLA Y FALSETE',
    title: 'Fonación con pajilla y falsete',
    intro: 'Una forma suave de encontrar lo alto de tu voz sin esfuerzo. Deja que la pajilla haga el trabajo.',
    where: {
      title: 'Desde dónde cantar',
      items: [
        'Apoya desde las costillas y el bajo vientre.',
        'Las costillas se mantienen abiertas.',
        'Las cuerdas vocales cierran suave. Sin apretar.',
        'Siente la vibración adelante, detrás de la nariz y los ojos.',
        'Nunca empujes desde el cuello.',
      ],
    },
    bubbles: {
      title: 'La pajilla en un vaso de agua',
      body: 'Pon la pajilla en un vaso de agua. Burbujas pequeñas y parejas muestran aire constante.',
    },
    diagram: {
      title: 'Las cuatro capas',
      layers: [
        { name: 'Vientre y costillas', note: 'Apoya desde las costillas y el bajo vientre. Las costillas se mantienen abiertas.' },
        { name: 'Cuerdas vocales', note: 'Cierran suave. Sin apretar.' },
        { name: 'Boca y cabeza', note: 'Vibración adelante, detrás de la nariz y los ojos.' },
        { name: 'Pajilla en el agua', note: 'Burbujas pequeñas y parejas muestran aire constante.' },
      ],
    },
    drill: {
      title: 'El ejercicio',
      steps: [
        'Desliza hacia arriba en «oo» a través de la pajilla.',
        'Sostén una nota alta con burbujas parejas.',
        'Saca la pajilla y canta la misma nota.',
      ],
    },
    video: 'Mira la demostración de pajilla de Ingo Titze',
    tracker: {
      title: 'Registro del estudiante',
      body: 'Anota el tiempo de sostén cada semana. Míralo crecer.',
      week: 'Semana',
      date: 'Fecha',
      hold: 'Tiempo de sostén (segundos)',
      note: 'Nota (opcional)',
      add: 'Añadir semana',
      empty: 'Aún no hay semanas anotadas.',
      best: 'Mejor tiempo',
      remove: 'Quitar',
      saveError: 'No se pudo guardar en este dispositivo. Tu entrada se muestra pero no se conserva.',
    },
  },
  fr: {
    eyebrow: 'PHONATION À LA PAILLE ET FAUSSET',
    title: 'Phonation à la paille et fausset',
    intro: 'Un moyen doux de trouver le haut de votre voix sans forcer. Laissez la paille faire le travail.',
    where: {
      title: "D'où chanter",
      items: [
        'Appuyez sur les côtes et le bas du ventre.',
        'Les côtes restent larges.',
        'Les cordes vocales se ferment doucement. Sans serrer.',
        'Sentez la vibration devant, derrière le nez et les yeux.',
        'Ne poussez jamais depuis le cou.',
      ],
    },
    bubbles: {
      title: "La paille dans un verre d'eau",
      body: "Mettez la paille dans un verre d'eau. De petites bulles régulières montrent un air stable.",
    },
    diagram: {
      title: 'Les quatre couches',
      layers: [
        { name: 'Ventre et côtes', note: 'Appuyez sur les côtes et le bas du ventre. Les côtes restent larges.' },
        { name: 'Cordes vocales', note: 'Se ferment doucement. Sans serrer.' },
        { name: 'Bouche et tête', note: 'Vibration devant, derrière le nez et les yeux.' },
        { name: "Paille dans l'eau", note: 'De petites bulles régulières montrent un air stable.' },
      ],
    },
    drill: {
      title: "L'exercice",
      steps: [
        'Montez sur « oo » à travers la paille.',
        'Tenez une note haute avec des bulles régulières.',
        'Retirez la paille et chantez la même note.',
      ],
    },
    video: "Voir la démo de paille d'Ingo Titze",
    tracker: {
      title: "Suivi de l'élève",
      body: 'Notez le temps de tenue chaque semaine. Regardez-le grandir.',
      week: 'Semaine',
      date: 'Date',
      hold: 'Temps de tenue (secondes)',
      note: 'Note (facultatif)',
      add: 'Ajouter la semaine',
      empty: 'Aucune semaine notée.',
      best: 'Meilleure tenue',
      remove: 'Supprimer',
      saveError: "Impossible d'enregistrer sur cet appareil. Votre entrée s'affiche mais n'est pas conservée.",
    },
  },
  pt: {
    eyebrow: 'FONAÇÃO COM CANUDO E FALSETE',
    title: 'Fonação com canudo e falsete',
    intro: 'Um jeito suave de encontrar o topo da sua voz sem esforço. Deixe o canudo fazer o trabalho.',
    where: {
      title: 'De onde cantar',
      items: [
        'Apoie nas costelas e na parte baixa da barriga.',
        'As costelas ficam abertas.',
        'As pregas vocais fecham suave. Sem apertar.',
        'Sinta a vibração na frente, atrás do nariz e dos olhos.',
        'Nunca empurre pelo pescoço.',
      ],
    },
    bubbles: {
      title: 'O canudo num copo de água',
      body: 'Coloque o canudo num copo de água. Bolhas pequenas e iguais mostram ar constante.',
    },
    diagram: {
      title: 'As quatro camadas',
      layers: [
        { name: 'Barriga e costelas', note: 'Apoie nas costelas e na parte baixa da barriga. As costelas ficam abertas.' },
        { name: 'Pregas vocais', note: 'Fecham suave. Sem apertar.' },
        { name: 'Boca e cabeça', note: 'Vibração na frente, atrás do nariz e dos olhos.' },
        { name: 'Canudo na água', note: 'Bolhas pequenas e iguais mostram ar constante.' },
      ],
    },
    drill: {
      title: 'O exercício',
      steps: [
        'Suba no «oo» pelo canudo.',
        'Segure uma nota alta com bolhas iguais.',
        'Tire o canudo e cante a mesma nota.',
      ],
    },
    video: 'Veja a demonstração de canudo de Ingo Titze',
    tracker: {
      title: 'Registro do aluno',
      body: 'Anote o tempo de sustentação a cada semana. Veja crescer.',
      week: 'Semana',
      date: 'Data',
      hold: 'Tempo de sustentação (segundos)',
      note: 'Nota (opcional)',
      add: 'Adicionar semana',
      empty: 'Nenhuma semana anotada.',
      best: 'Melhor tempo',
      remove: 'Remover',
      saveError: 'Não foi possível salvar neste aparelho. Sua entrada aparece mas não é guardada.',
    },
  },
};
