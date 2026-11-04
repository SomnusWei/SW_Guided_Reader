"""思维导图：一本书可以有多张图（全书总结 / 章节总结），节点正文支持行内
Markdown，并可用 ``@{uuid|文本}`` 弱引用 PDF 批注。

数据只在本地 ``state.sqlite3``（迁移 33），不经过任何外部服务。
"""

from reader_service.mindmap.service import (
    MindMapConflict,
    MindMapNotFound,
    MindMapService,
)
from reader_service.mindmap_schema import MINDMAP_SCHEMA

__all__ = [
    "MindMapService",
    "MindMapNotFound",
    "MindMapConflict",
    "MINDMAP_SCHEMA",
]
