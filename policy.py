import re

CONTACT = re.compile(
    r"https?://|www\.|(?:t\.me|telegram\.me)/|\b[a-z0-9-]+\.(?:com|net|org|in|me|gg|io)\b"
    r"|@[\w.]+|(?:\d[\s().+-]*){7,}", re.IGNORECASE,
)


def public_text(value: str, limit: int) -> bool:
    return 0 < len(value.strip()) <= limit and not CONTACT.search(value)
