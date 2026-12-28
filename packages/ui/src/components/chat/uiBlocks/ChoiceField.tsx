import React from 'react';
import { blockProps, choiceOption } from './catalog';
import { FormContext, useBlockProps, type NodeProps } from './blockForm';
import { ChoiceInput } from './ChoiceInput';

export function Choice({ props }: NodeProps) {
  const value = useBlockProps(blockProps.Choice, props);
  const form = React.useContext(FormContext);
  if (!value) return null;
  const question = value.label || value.name;
  const current = form.values[value.name];
  const chosen = Array.isArray(current) ? current : current ? [current] : [];
  const toggle = (option: string) => {
    if (!value.multiple) {
      form.setValue(value.name, chosen.includes(option) ? '' : option);
      return;
    }
    form.setValue(value.name, chosen.includes(option) ? chosen.filter((item) => item !== option) : [...chosen, option]);
  };
  const options = value.options.map((entry) => choiceOption.parse(entry));
  return (
    <ChoiceInput
      label={value.label}
      question={question}
      options={options}
      multiple={value.multiple}
      chosen={chosen}
      disabled={form.disabled}
      readOnly={form.readOnly}
      onToggle={toggle}
      note={form.fieldNotes.get(value.name) ?? ''}
      onNote={(note) => form.setFieldNote(value.name, note)}
    />
  );
}
