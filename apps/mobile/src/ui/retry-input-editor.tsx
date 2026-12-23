import React, { useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { Field, PrimaryButton, SecondaryButton } from './primitives';
import { spacing, typography } from './tokens';

export function RetryInputEditor({
  initialText,
  failureReason,
  onSave,
  onDelete,
}: {
  initialText: string;
  failureReason: string | null;
  onSave: (text: string) => void;
  onDelete: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [error, setError] = useState<string | null>(null);
  const trimmed = text.trim();

  const save = () => {
    try {
      onSave(trimmed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存修改，请稍后再试');
    }
  };

  const remove = () => {
    Alert.alert('删除这条失败原文？', '删除后将从待处理区移除。', [
      { text: '取消', style: 'cancel' },
      {
        text: '确认删除',
        style: 'destructive',
        onPress: () => {
          try {
            onDelete();
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '无法删除，请稍后再试');
          }
        },
      },
    ]);
  };

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {failureReason && <Text style={typography.secondary}>{failureReason}</Text>}
        <Field
          accessibilityLabel="要重新整理的文字"
          value={text}
          onChangeText={(value) => {
            setText(value);
            setError(null);
          }}
          multiline
          textAlignVertical="top"
          maxLength={4000}
          style={styles.input}
        />
        <Text style={typography.caption}>首次提交的原文会保留。</Text>
        {error && (
          <Text accessibilityRole="alert" style={typography.secondary}>
            {error}
          </Text>
        )}
        <PrimaryButton
          label="修改后重新整理"
          disabled={trimmed.length === 0 || trimmed === initialText}
          onPress={save}
        />
        <SecondaryButton label="删除原文" danger onPress={remove} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { gap: spacing.md, paddingBottom: spacing.xxl },
  input: { minHeight: 128 },
});
