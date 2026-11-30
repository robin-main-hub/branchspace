//! Checkbox tasks parsed from page markdown.
//!
//! Fenced code is ignored. Four-space indented tasks stay visible so nested lists work.
//! Checkbox edits replace only the single byte inside the brackets.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::markdown_scan::{code_mask, region_masked};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskItem {
    pub index: u32,
    pub line: u32,
    pub depth: u8,
    pub checked: bool,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskChange {
    pub task_index: u32,
    pub expected_text: String,
    pub checked: bool,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TaskError {
    #[error("empty task changes")]
    EmptyChanges,
    #[error("too many task changes")]
    TooManyChanges,
    #[error("task anchor mismatch for {task_index}")]
    AnchorMismatch { task_index: u32 },
}

struct LocatedTask {
    item: TaskItem,
    checkbox_byte: usize,
    raw_text: String,
}

pub fn parse_tasks(markdown: &str) -> Vec<TaskItem> {
    locate_tasks(markdown)
        .into_iter()
        .map(|task| task.item)
        .collect()
}

pub fn set_tasks(markdown: &str, changes: &[TaskChange]) -> Result<String, TaskError> {
    if changes.is_empty() {
        return Err(TaskError::EmptyChanges);
    }
    if changes.len() > 64 {
        return Err(TaskError::TooManyChanges);
    }
    let located = locate_tasks(markdown);
    let mut selected: BTreeMap<u32, &TaskChange> = BTreeMap::new();
    for change in changes {
        selected.insert(change.task_index, change);
    }
    let mut edits = Vec::with_capacity(selected.len());
    for (index, change) in selected {
        let Some(task) = located.iter().find(|task| task.item.index == index) else {
            return Err(TaskError::AnchorMismatch { task_index: index });
        };
        if task.raw_text.trim() != change.expected_text {
            return Err(TaskError::AnchorMismatch { task_index: index });
        }
        edits.push((task.checkbox_byte, if change.checked { b'x' } else { b' ' }));
    }
    let mut bytes = markdown.as_bytes().to_vec();
    for (position, byte) in edits {
        bytes[position] = byte;
    }
    String::from_utf8(bytes).map_err(|_| TaskError::AnchorMismatch { task_index: 0 })
}

fn locate_tasks(markdown: &str) -> Vec<LocatedTask> {
    let mask = code_mask(markdown);
    let bytes = markdown.as_bytes();
    let mut tasks = Vec::new();
    let mut offset = 0;
    let mut line_no = 1u32;
    while offset < bytes.len() {
        let line_start = offset;
        while offset < bytes.len() && bytes[offset] != b'\n' {
            offset += 1;
        }
        let mut line_end = offset;
        if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end -= 1;
        }
        if let Some(task) =
            parse_task_line(markdown, &mask, line_start, line_end, line_no, tasks.len())
        {
            tasks.push(task);
        }
        if offset < bytes.len() {
            offset += 1;
        }
        line_no = line_no.saturating_add(1);
    }
    tasks
}

fn parse_task_line(
    markdown: &str,
    mask: &[bool],
    line_start: usize,
    line_end: usize,
    line_no: u32,
    index: usize,
) -> Option<LocatedTask> {
    let line = &markdown[line_start..line_end];
    let bytes = line.as_bytes();
    let mut cursor = 0;
    let mut indent = 0u32;
    while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
        indent = indent.saturating_add(if bytes[cursor] == b'\t' { 2 } else { 1 });
        cursor += 1;
    }
    while cursor < bytes.len() && bytes[cursor] == b'>' {
        cursor += 1;
        while cursor < bytes.len() && bytes[cursor] == b' ' {
            cursor += 1;
        }
    }
    if cursor >= bytes.len() {
        return None;
    }
    if bytes[cursor] == b'-' || bytes[cursor] == b'*' || bytes[cursor] == b'+' {
        cursor += 1;
    } else if bytes[cursor].is_ascii_digit() {
        while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
            cursor += 1;
        }
        if cursor >= bytes.len() || (bytes[cursor] != b'.' && bytes[cursor] != b')') {
            return None;
        }
        cursor += 1;
    } else {
        return None;
    }
    if cursor >= bytes.len() || bytes[cursor] != b' ' {
        return None;
    }
    cursor += 1;
    if cursor + 2 >= bytes.len() || bytes[cursor] != b'[' || bytes[cursor + 2] != b']' {
        return None;
    }
    let inner = bytes[cursor + 1];
    if inner != b' ' && inner != b'x' && inner != b'X' {
        return None;
    }
    let checkbox_rel = cursor + 1;
    cursor += 3;
    if cursor >= bytes.len() || bytes[cursor] != b' ' {
        return None;
    }
    cursor += 1;
    let checkbox_byte = line_start + checkbox_rel;
    if region_masked(mask, line_start + checkbox_rel, checkbox_byte + 1) {
        return None;
    }
    let raw_text = line[cursor..].to_owned();
    let index = u32::try_from(index).ok()?;
    Some(LocatedTask {
        item: TaskItem {
            index,
            line: line_no,
            depth: u8::try_from(indent / 2).unwrap_or(u8::MAX),
            checked: inner == b'x' || inner == b'X',
            text: raw_text.trim().to_owned(),
        },
        checkbox_byte,
        raw_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_fences_and_keeps_nested_and_quoted_tasks() {
        let markdown = "```\n- [ ] hidden\n```\n- [ ] parent\n  - [x] child\n    - [ ] deeper\n> - [ ] quoted\n1. [X] numbered\n2) [ ] paren\n- [ ] real `- [ ] fake`\n    ```\n    - [ ] indented fence is not a fence\n    ```\n~~~\n- [ ] tilde hidden\n~~~\n";
        let tasks = parse_tasks(markdown);
        let texts: Vec<&str> = tasks.iter().map(|task| task.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "parent",
                "child",
                "deeper",
                "quoted",
                "numbered",
                "paren",
                "real `- [ ] fake`",
                "indented fence is not a fence",
            ]
        );
        assert_eq!(tasks[0].index, 0);
        assert_eq!(tasks[0].line, 4);
        assert_eq!(tasks[0].depth, 0);
        assert!(!tasks[0].checked);
        assert_eq!(tasks[1].depth, 1);
        assert!(tasks[1].checked);
        assert_eq!(tasks[2].depth, 2);
        assert!(tasks[4].checked);
        assert!(!texts.iter().any(|text| text.contains("hidden")));
    }

    #[test]
    fn crlf_checkbox_edit_changes_one_byte() {
        let markdown = "- [ ] alpha\r\n- [X] beta\r\n";
        let updated = set_tasks(
            markdown,
            &[
                TaskChange {
                    task_index: 0,
                    expected_text: "alpha".to_owned(),
                    checked: true,
                },
                TaskChange {
                    task_index: 0,
                    expected_text: "alpha".to_owned(),
                    checked: false,
                },
                TaskChange {
                    task_index: 1,
                    expected_text: "beta".to_owned(),
                    checked: true,
                },
            ],
        )
        .expect("edit");
        let diffs = markdown
            .bytes()
            .zip(updated.bytes())
            .filter(|(before, after)| before != after)
            .count();
        assert_eq!(diffs, 1);
        assert!(updated.contains("\r\n"));
        assert!(updated.contains("- [ ] alpha\r\n"));
        assert!(updated.contains("- [x] beta\r\n"));
        assert!(!updated.contains("[X]"));
    }

    #[test]
    fn anchor_mismatch_and_batch_limits() {
        let markdown = "- [ ] alpha\n";
        let mismatch = set_tasks(
            markdown,
            &[TaskChange {
                task_index: 0,
                expected_text: "beta".to_owned(),
                checked: true,
            }],
        )
        .expect_err("text");
        assert_eq!(mismatch, TaskError::AnchorMismatch { task_index: 0 });
        let missing = set_tasks(
            markdown,
            &[TaskChange {
                task_index: 3,
                expected_text: "alpha".to_owned(),
                checked: true,
            }],
        )
        .expect_err("index");
        assert_eq!(missing, TaskError::AnchorMismatch { task_index: 3 });
        assert_eq!(
            set_tasks(markdown, &[]).expect_err("empty"),
            TaskError::EmptyChanges
        );
        let too_many = vec![
            TaskChange {
                task_index: 0,
                expected_text: "alpha".to_owned(),
                checked: true,
            };
            65
        ];
        assert_eq!(
            set_tasks(markdown, &too_many).expect_err("cap"),
            TaskError::TooManyChanges
        );
    }
}
