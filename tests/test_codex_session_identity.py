import json

from scripts.codex_session_identity import is_subagent_session, read_session_identity, session_kind


def _write_session(root, thread_id, payload):
    path = root / "sessions" / "2026" / "08"
    path.mkdir(parents=True)
    (path / f"rollout-{thread_id}.jsonl").write_text(
        json.dumps({"type": "session_meta", "payload": {"session_id": thread_id, **payload}}) + "\n"
        + json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "private"}}) + "\n",
        encoding="utf-8",
    )


def test_reads_subagent_object_source_without_returning_transcript(tmp_path):
    _write_session(tmp_path, "thread-object", {"source": {"subagent": {"thread_spawn": {}}}})

    assert is_subagent_session("thread-object", tmp_path) is True
    identity = read_session_identity("thread-object", tmp_path)
    assert identity["source"] == ""
    assert "private" not in json.dumps(identity)


def test_reads_empty_subagent_object_as_structured_subagent_evidence(tmp_path):
    _write_session(tmp_path, "thread-empty-subagent", {"source": {"subagent": {}}})

    assert session_kind("thread-empty-subagent", tmp_path) == "subagent"


def test_reads_subagent_thread_source_variant(tmp_path):
    _write_session(tmp_path, "thread-string", {"source": "vscode", "thread_source": "subagent"})

    assert is_subagent_session("thread-string", tmp_path) is True


def test_explicit_desktop_markers_override_cli_thread_source(tmp_path):
    _write_session(tmp_path, "thread-fork", {
        "source": "vscode", "originator": "Codex Desktop", "thread_source": "cli",
    })

    assert session_kind("thread-fork", tmp_path) == "codex-desktop"


def test_explicit_cli_runtime_is_kept_as_cli(tmp_path):
    _write_session(tmp_path, "thread-cli", {
        "source": "cli", "originator": "codex-tui", "thread_source": "user",
    })

    assert session_kind("thread-cli", tmp_path) == "codex-cli"


def test_cli_thread_source_is_a_fallback_without_runtime_markers(tmp_path):
    _write_session(tmp_path, "thread-cli-fallback", {"thread_source": "cli"})

    assert session_kind("thread-cli-fallback", tmp_path) == "codex-cli"


def test_valid_identity_without_known_markers_uses_watcher_owned_desktop_fallback(tmp_path):
    _write_session(tmp_path, "thread-runtime-fallback", {
        "source": "exec", "thread_source": "user",
    })

    assert session_kind("thread-runtime-fallback", tmp_path) == "codex-desktop"


def test_subagent_identity_stays_higher_priority_than_cli_thread_source(tmp_path):
    _write_session(tmp_path, "thread-subagent-fork", {
        "source": {"type": "subagent"}, "originator": "Codex Desktop", "thread_source": "cli",
    })

    assert session_kind("thread-subagent-fork", tmp_path) == "subagent"


def test_unknown_session_is_not_assumed_to_be_subagent(tmp_path):
    assert is_subagent_session("missing", tmp_path) is False


def test_does_not_accept_a_filename_substring_with_a_different_session_id(tmp_path):
    _write_session(tmp_path, "foobar", {"source": {"subagent": {}}})

    assert is_subagent_session("foo", tmp_path) is False


def test_fork_uses_its_own_id_and_ignores_copied_parent_meta(tmp_path):
    directory = tmp_path / "sessions"
    directory.mkdir()
    # Both IDs occur in the filename, so both lookups probe this file directly.
    rows = [
        {"type": "session_meta", "payload": {"id": " ", "source": "cli"}},
        {"type": "session_meta", "payload": {
            "id": " Branch ", "session_id": "root", "forked_from_id": "root",
            "source": "vscode", "originator": "Codex Desktop", "thread_source": "cli",
        }},
        {"type": "session_meta", "payload": {"id": "root", "source": "cli"}},
    ]
    (directory / "rollout-root-Branch.jsonl").write_text(
        "".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8"
    )

    assert session_kind("Branch", tmp_path) == "codex-desktop"
    assert session_kind("root", tmp_path) is None


def test_index_uses_current_id_even_if_numeric_zero(tmp_path):
    _write_session(tmp_path, "other", {"id": 0, "session_id": "legacy", "source": "cli"})

    assert session_kind("0", tmp_path) == "codex-cli"
    assert session_kind("legacy", tmp_path) is None


def test_unusable_current_id_falls_back_to_legacy_session_id(tmp_path):
    _write_session(tmp_path, "legacy", {"id": True, "source": "cli"})

    assert session_kind("legacy", tmp_path) == "codex-cli"


def test_finds_parent_thread_id_in_a_child_rollout_header(tmp_path):
    path = tmp_path / "sessions" / "2026"
    path.mkdir(parents=True)
    (path / "rollout-child.jsonl").write_text(json.dumps({
        "type": "session_meta",
        "payload": {
            "session_id": "parent-thread",
            "source": {"subagent": {"thread_spawn": {"parent_thread_id": "parent-thread"}}},
            "thread_source": "subagent",
        },
    }) + "\n", encoding="utf-8")

    assert is_subagent_session("parent-thread", tmp_path) is True
    assert session_kind("parent-thread", tmp_path) == "subagent"
