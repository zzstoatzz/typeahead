"""Fetch one small HTTPS image for the preview, with no ambient credentials."""

import http.client
import ipaddress
import socket
import ssl
import sys
from urllib.parse import urlsplit, urljoin

LIMIT = 256 * 1024
TYPES = {
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/svg+xml",
    "image/x-icon",
    "image/vnd.microsoft.icon",
}


def public_ip(host):
    answers = socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)
    for answer in answers:
        addr = ipaddress.IPv4Address(answer[4][0])
        if addr.is_global and not addr.is_multicast and not addr.is_reserved:
            return str(addr)
    raise ValueError("no public address")


class PublicHTTPS(http.client.HTTPSConnection):
    def connect(self):
        # Only dial the numeric address checked above. Keep the original name
        # for the HTTP host, SNI and certificate verification.
        raw = socket.create_connection((public_ip(self.host), 443), timeout=2)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except Exception:
            raw.close()
            raise


def image(url):
    for _ in range(3):
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.port not in (None, 443)
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise ValueError("invalid endpoint")
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        client = PublicHTTPS(
            parsed.hostname, timeout=2, context=ssl.create_default_context()
        )
        try:
            client.request(
                "GET",
                target,
                headers={"Accept": "image/*", "User-Agent": "typeahead-source-icon/1"},
            )
            with client.getresponse() as res:
                if res.status in (301, 302, 303, 307, 308) and res.getheader(
                    "Location"
                ):
                    url = urljoin(url, res.getheader("Location"))
                    continue
                if res.status != 200:
                    return None
                kind = res.getheader("Content-Type", "").split(";")[0].strip().lower()
                if kind in ("", "application/octet-stream") and parsed.path.endswith(
                    ".ico"
                ):
                    kind = "image/x-icon"
                if (
                    kind not in TYPES
                    or int(res.getheader("Content-Length", "0")) > LIMIT
                ):
                    return None
                data = res.read(LIMIT + 1)
                if 0 < len(data) <= LIMIT:
                    return kind.encode() + b"\n" + data
                return None
        finally:
            client.close()


if __name__ == "__main__":
    for candidate in sys.argv[1:]:
        try:
            body = image(candidate)
        except (OSError, ValueError, http.client.HTTPException):
            continue
        if body:
            sys.stdout.buffer.write(body)
            break
