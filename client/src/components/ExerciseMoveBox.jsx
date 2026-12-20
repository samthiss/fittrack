import Icon from './Icon';

// Le numéro d'un exercice dans sa liste, avec une flèche au-dessus pour le monter d'une place et
// une en dessous pour le descendre. Prend la place de la case numérotée, pour ne pas ajouter deux
// boutons de plus à une ligne qui en a déjà trois sur un téléphone.
export const moveItem = (list, from, to) => {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
};

const arrowStyle = (disabled) => ({
  border: 0,
  background: 'transparent',
  padding: 0,
  height: 16,
  width: 40,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: disabled ? 'default' : 'pointer',
  color: 'var(--acc)',
  opacity: disabled ? 0.25 : 1,
});

export default function ExerciseMoveBox({ index, count, onMove }) {
  const first = index === 0;
  const last = index === count - 1;
  return (
    <span className="meal-icon-box" style={{ flexDirection: 'column', height: 'auto', padding: '2px 0', gap: 0 }}>
      <button
        type="button"
        style={arrowStyle(first)}
        disabled={first}
        onClick={(e) => {
          e.stopPropagation();
          onMove(index, index - 1);
        }}
        aria-label="Monter"
      >
        <Icon name="chevron-up" size={15} />
      </button>
      <b style={{ fontSize: 14, fontWeight: 700, lineHeight: '18px' }}>{index + 1}</b>
      <button
        type="button"
        style={arrowStyle(last)}
        disabled={last}
        onClick={(e) => {
          e.stopPropagation();
          onMove(index, index + 1);
        }}
        aria-label="Descendre"
      >
        <Icon name="chevron-down" size={15} />
      </button>
    </span>
  );
}
