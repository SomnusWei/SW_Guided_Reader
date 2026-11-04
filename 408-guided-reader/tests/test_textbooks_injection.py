"""2.1 教材检索的注入与出处（方案 §13.6–13.7 的验收）。

这里测的是**问答主链路**：检索块进不进提示词、编号校验有没有生效、
状态码有没有传到前端。切片/索引/排序的正确性在 test_textbooks_*.py，
这里用一份 6 行的微型语料把装配问题单独隔出来。

为什么走 `follow_up` 而不是首问：首问的检索词是「选区文字 + 补充提问」，
测试用的 PDF 选区（"总线事务"）会混进来，让断言依赖排序权重。
`follow_up` 的检索词就是提问本身，能干净地验"检索 → 注入 → 校验"三段。
"""
from __future__ import annotations

import pytest

from reader_service.assistant import AssistantService
from reader_service.textbooks import TextbookService

# 复用问AI 测试的装配（PDF + foundation + outline + 假 provider）
from test_ask_about_this import MockAdapter, assistant_fixture, focused, runtime, selection  # noqa: F401

CORPUS = {
    "001-伤寒论.txt": """<篇名>辨太阳病脉证并治上
太阳之为病，脉浮，头项强痛而恶寒。
太阳中风，阳浮而阴弱，啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。
桂枝汤方：桂枝三两，芍药三两，生姜三两，大枣十二枚，甘草二两，右五味，以水七升，微火煮取三升，适寒温，服一升。
服已须臾，啜热稀粥一升余，以助药力。温覆令一时许，遍身漐漐微似有汗者益佳，不可令如水流漓，病必不除。
若一服汗出病差，停后服，不必尽剂。若不汗，更服依前法。又不汗，后服小促其间，半日许令三服尽。
桂枝本为解肌，若其人脉浮紧，发热汗不出者，不可与之也。常须识此，勿令误也。
""",
    "002-中医内科学.txt": """<篇名>感冒
感冒是感受触冒风邪所导致的常见外感疾病，临床表现以鼻塞、流涕、喷嚏、咳嗽、头痛、恶寒、发热、全身不适为特征。
<篇名>咳嗽
咳嗽是指肺失宣降，肺气上逆作声，咯吐痰液而言，为肺系疾病的主要证候之一。
""",
}

ANSWER_WITH_CITATION = (
    "桂枝汤由桂枝、芍药、生姜、大枣、甘草五味组成[1]，"
    "服后啜热粥、温覆取微汗[1]。另有旁证见[9]。"
)


@pytest.fixture
def textbooks(tmp_path):
    corpus = tmp_path / "中医教材"
    corpus.mkdir()
    for name, text in CORPUS.items():
        corpus.joinpath(name).write_text(text, encoding="utf-8")
    service = TextbookService(tmp_path / "tb-data", root=corpus)
    built = service.build("standard")
    assert built["state"] == "done", built
    return service


def make_assistant(fixture, textbooks, answers):
    adapter = MockAdapter(answers)
    assistant = AssistantService(fixture["contexts"], runtime(adapter), textbooks=textbooks)
    return assistant, adapter


def last_turn(state):
    """当前层级最新一轮（turn 挂在 current["turns"] 里，不是 current 本身）。"""
    return focused(state)["turns"][-1]


def first_turn(assistant, revision_id, *, answer="先给一个不带出处的解释。"):
    state = assistant.ask_selection(
        "reader-session-textbooks", revision_id, 3, question="这一句怎么理解", **selection(3)
    )
    assert last_turn(state)["answer"] == answer
    return focused(state)["root_id"]


def system_prompts(adapter):
    return [call["body"]["messages"][0]["content"] for call in adapter.calls]


def test_follow_up_injects_retrieval_block_and_returns_citations(assistant_fixture, textbooks):
    assistant, adapter = make_assistant(
        assistant_fixture, textbooks, ["先给一个不带出处的解释。", ANSWER_WITH_CITATION]
    )
    root_id = first_turn(assistant, assistant_fixture["revision_id"])

    state = assistant.follow_up("reader-session-textbooks", root_id, "桂枝汤的组成是什么")
    turn = last_turn(state)

    assert turn["retrieval_status"] == "used"
    citations = turn["citations"]
    assert 1 <= len(citations) <= 5, citations
    assert [item["index"] for item in citations] == list(range(1, len(citations) + 1))

    top = citations[0]
    assert top["title"] == "伤寒论"
    assert top["heading"] == "辨太阳病脉证并治上"
    assert top["category"] == "经典"
    assert top["chunk_id"] > 0
    assert top["path"].endswith("001-伤寒论.txt")
    assert "text" not in top, "回答里不该背正文，正文走 /api/library/chunk/<id>"
    assert set(top) <= {
        "index", "chunk_id", "title", "category", "heading",
        "path", "char_start", "score",
    }

    # 提示词：检索块在基座之后，编号与本轮 citations 一一对应
    prompt = system_prompts(adapter)[-1]
    assert "【本地教材检索结果】" in prompt
    assert "引用规则" in prompt
    assert "[1] 《伤寒论》" in prompt
    assert "桂枝汤方" in prompt

    # 校验层：越界编号被剥离，回答其余部分不动
    assert "[9]" not in turn["answer"]
    assert "另有旁证见。" in turn["answer"]
    assert "[1]" in turn["answer"], "合法编号要留着，前端靠它做 chip"
    types = [warning["type"] for warning in turn["citation_warnings"]]
    assert types == ["out_of_range"], turn["citation_warnings"]

    # 追问每一轮都要重新检索，不能把首轮的片段一直挂着
    assert "【本地教材检索结果】" not in system_prompts(adapter)[0]


def test_unrelated_question_does_not_inject_or_cite(assistant_fixture, textbooks):
    assistant, adapter = make_assistant(
        assistant_fixture, textbooks, ["先给一个不带出处的解释。", "本地教材中未检索到相关内容[3]。"]
    )
    root_id = first_turn(assistant, assistant_fixture["revision_id"])

    state = assistant.follow_up("reader-session-textbooks", root_id, "量子纠缠与贝尔不等式")
    turn = last_turn(state)

    assert turn["retrieval_status"] == "none"
    assert "citations" not in turn, "没检索到就不该给空出处数组，前端要能区分"
    assert "【本地教材检索结果】" not in system_prompts(adapter)[-1]
    # 没有出处时不做编号校验（max_index=0 会把所有 [n] 都当越界剥掉，反而更糟）
    assert turn["answer"] == "本地教材中未检索到相关内容[3]。"
    assert "citation_warnings" not in turn


def test_disabled_switch_reports_disabled(assistant_fixture, textbooks):
    textbooks.update_settings({"enabled": False})
    assistant, adapter = make_assistant(
        assistant_fixture, textbooks, ["先给一个不带出处的解释。", "关了检索也照样回答。"]
    )
    root_id = first_turn(assistant, assistant_fixture["revision_id"])

    state = assistant.follow_up("reader-session-textbooks", root_id, "桂枝汤的组成是什么")
    turn = last_turn(state)
    assert turn["retrieval_status"] == "disabled"
    assert "citations" not in turn
    assert "【本地教材检索结果】" not in system_prompts(adapter)[-1]


def test_missing_index_reports_not_indexed_and_keeps_answering(assistant_fixture, tmp_path):
    corpus = tmp_path / "中医教材"
    corpus.mkdir()
    corpus.joinpath("001-伤寒论.txt").write_text(CORPUS["001-伤寒论.txt"], encoding="utf-8")
    service = TextbookService(tmp_path / "tb-data", root=corpus)  # 挂载了但不建索引

    assistant, _ = make_assistant(
        assistant_fixture, service, ["先给一个不带出处的解释。", "没有索引也能答。"]
    )
    root_id = first_turn(assistant, assistant_fixture["revision_id"])
    state = assistant.follow_up("reader-session-textbooks", root_id, "桂枝汤的组成是什么")
    turn = last_turn(state)
    assert turn["retrieval_status"] == "not_indexed"
    assert turn["answer"] == "没有索引也能答。"


def test_no_mount_reports_not_mounted(assistant_fixture, tmp_path):
    service = TextbookService(tmp_path / "tb-data")  # 没挂载、没 root
    assistant, _ = make_assistant(
        assistant_fixture, service, ["先给一个不带出处的解释。", "没挂载也能答。"]
    )
    root_id = first_turn(assistant, assistant_fixture["revision_id"])
    state = assistant.follow_up("reader-session-textbooks", root_id, "桂枝汤的组成是什么")
    assert last_turn(state)["retrieval_status"] == "not_mounted"


def test_no_textbook_service_reports_disabled(assistant_fixture):
    """没装教材服务（老配置/测试环境）时必须静默退化为通用作答。"""
    adapter = MockAdapter(["先给一个不带出处的解释。", "通用作答。"])
    assistant = AssistantService(assistant_fixture["contexts"], runtime(adapter))
    root_id = first_turn(assistant, assistant_fixture["revision_id"])
    state = assistant.follow_up("reader-session-textbooks", root_id, "桂枝汤的组成是什么")
    assert last_turn(state)["retrieval_status"] == "disabled"


def test_retrieval_block_stays_within_budget(tmp_path):
    """§13.6：注入块有上限，超了截断而不是把整本教材塞进上下文。"""
    from reader_service.textbooks.citations import build_retrieval_block
    from reader_service.textbooks.retriever import SearchHit

    hits = [
        SearchHit(
            chunk_id=index,
            doc_id=1,
            doc_path="中医教材/001-伤寒论.txt",
            title="伤寒论",
            category="经典",
            heading=f"辨太阳病脉证并治上 > 第{index}节",
            text="桂枝汤方：" + "桂枝三两芍药三两" * 80,
            seq=index,
            char_start=index * 500,
            char_end=index * 500 + 500,
            score=1.0,
        )
        for index in range(1, 6)
    ]
    block = build_retrieval_block(hits)
    assert len(block) <= 2500 + 32, len(block)
    assert block.count("《伤寒论》") < 5, "超预算的片段应被截掉，不是全塞进来"
    assert "【本地教材检索结果】" in block
