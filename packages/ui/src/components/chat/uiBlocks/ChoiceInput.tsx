import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button as UiButton } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Radio } from '@/components/ui/radio';
import { useAfterPress } from '@/hooks/useAfterPress';
import { useI18n } from '@/lib/i18n';
import { dominantTextDirection } from '@/lib/i18n/textDirection';
import { cn } from '@/lib/utils';
import { NoteToggle, ShortTextarea } from './NoteField';

type ChoiceInputProps = {
  label?: string;
  labelContent?: React.ReactNode;
  question: string;
  options: readonly { label: string; description?: string; hint?: string }[];
  multiple?: boolean;
  chosen: readonly string[];
  disabled: boolean;
  readOnly?: boolean;
  onToggle: (option: string) => void;
  note: string;
  onNote: (note: string) => void;
  noteOpen?: boolean;
  onNoteOpenChange?: (open: boolean) => void;
  showNoteLink?: boolean;
};

export function ChoiceInput({ label, labelContent, question, options, multiple, chosen, disabled, readOnly, onToggle, note, onNote,
  noteOpen: sharedOpen, onNoteOpenChange, showNoteLink }: ChoiceInputProps) {
  const { t } = useI18n();
  const [localOpen, setLocalOpen] = React.useState(false);
  const noteOpen = sharedOpen ?? localOpen;
  const setNoteOpen = onNoteOpenChange ?? setLocalOpen;
  const [noteOpened, setNoteOpened] = React.useState(false);
  const foldEmptyNote = useAfterPress(noteOpen, () => {
    if (!disabled && !note.trim()) setNoteOpen(false);
  });
  const openNote = () => {
    setNoteOpen(true);
    setNoteOpened(true);
  };
  const showNote = noteOpen || note.trim() !== '';
  const noteToggle = readOnly || showNote ? null : (
    <UiButton
      type="button"
      variant="ghost"
      size="xs"
      className="-my-1 px-1 has-[>svg]:px-1"
      disabled={disabled}
      aria-label={t('chat.uiBlock.note.addTo', { question })}
      title={t('chat.uiBlock.note.add')}
      onClick={openNote}
    >
      <Icon name="sticky-note" className="size-3.5" />
    </UiButton>
  );
  const dir = dominantTextDirection(label, ...options.flatMap((option) => [option.label, option.description]));
  return (
    <div dir={dir} className="flex flex-col gap-0.5">
      {(label || noteToggle) && (
        <div className="flex items-center gap-1">
          {label && (labelContent
            ? <div className="min-w-0 font-medium">{labelContent}</div>
            : <span className="min-w-0 typography-meta font-medium text-foreground">{label}</span>)}
          {noteToggle}
        </div>
      )}
      <div className="flex flex-col gap-0.5" role="group" aria-label={question}>
        {options.map(({ label: option, description, hint }) => {
          const selected = chosen.includes(option);
          const toggle = () => { if (!disabled) onToggle(option); };
          const accessibleLabel = hint ? `${option} (${hint})` : option;
          return (
            <div
              key={option}
              onClick={toggle}
              className={cn('rounded-lg px-2.5 py-2 transition-colors duration-150 pointer-coarse:min-h-11', selected && 'bg-interactive-selection',
                disabled ? 'cursor-not-allowed opacity-60' : cn('cursor-pointer', !selected && 'hover:bg-[var(--interactive-hover)]'))}
            >
              <div className="flex items-center gap-2">
                {multiple
                  ? <Checkbox checked={selected} onChange={toggle} disabled={disabled} ariaLabel={accessibleLabel} />
                  : <Radio checked={selected} onChange={toggle} disabled={disabled} ariaLabel={accessibleLabel} deselectable />}
                <span className={cn('typography-meta min-w-0', selected ? 'text-interactive-selection-foreground' : 'text-foreground/80')}>
                  {option}{hint ? <span className="text-muted-foreground"> ({hint})</span> : null}
                </span>
              </div>
              {description && <div className="typography-micro break-words ps-[22px] text-muted-foreground">{description}</div>}
            </div>
          );
        })}
      </div>
      {showNoteLink && noteToggle ? <div className="mt-1.5 flex"><NoteToggle disabled={disabled} onOpen={openNote} /></div> : null}
      {showNote && (
        <ShortTextarea
          className="mt-1 min-h-10"
          rows={1}
          value={note}
          placeholder={t('chat.uiBlock.note.placeholder')}
          aria-label={t('chat.uiBlock.note.on', { question })}
          disabled={disabled}
          autoFocus={noteOpened}
          onFocus={() => setNoteOpened(false)}
          onChange={(event) => onNote(event.target.value)}
          onBlur={foldEmptyNote}
        />
      )}
    </div>
  );
}
