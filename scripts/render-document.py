"""Read one authorized ledger snapshot from stdin. No files or network needed."""
import base64
import csv
import io
import json
import sys
from datetime import datetime, timezone

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas

INK, GREEN, MUTED, PALE = "#173B35", "#176451", "#526860", "#ECF4F0"
WIDTH, HEIGHT = A4


def dollars(cents, grouping=True):
    units, fraction = divmod(abs(int(cents)), 100)
    sign = "-" if int(cents) < 0 else ""
    whole = f"{units:,}" if grouping else str(units)
    return f"{sign}{whole}.{fraction:02d}"


def utc(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc)


def text(page, x, y, value, size=10, color=INK, bold=False, right=False, width=500):
    font = "Helvetica-Bold" if bold else "Helvetica"
    size = min(size, size * width / max(1, page.stringWidth(value, font, size)))
    page.setFillColor(HexColor(color))
    page.setFont(font, size)
    draw = page.drawRightString if right else page.drawString
    draw(x, HEIGHT-y, value)


def box(page, x, y, width, height, fill=PALE):
    page.setFillColor(HexColor(fill))
    page.roundRect(x, HEIGHT-y-height, width, height, 7, stroke=0, fill=1)


def heading(page, title, number=1, count=1):
    page.setTitle(title)
    box(page, 38, 34, 28, 28, INK)
    text(page, 46, 55, "L", 19, "#FFFFFF", True)
    text(page, 76, 54, "Ledger", 17, bold=True)
    text(page, 557, 52, "FINANCIAL SIMULATION    /    USD", 9, MUTED, True, True)
    text(page, 38, 107, title, 25, bold=True)
    page.setStrokeColor(HexColor("#D5E3DE"))
    page.line(38, 53, 557, 53)
    text(page, 38, 811, "Simulated funds only. All dates and times are UTC.", 9, MUTED)
    text(page, 557, 811, f"{number} / {count}", 9, MUTED, right=True)


def receipt(page, data):
    heading(page, "Transaction receipt")
    text(page, 38, 133, "Receipt ID    " + data["receiptId"], 10, MUTED)
    box(page, 38, 163, 519, 112, INK)
    text(page, 58, 195, data["type"].upper() + "    /    POSTED", 10, "#C6E5D8", True)
    text(page, 58, 245, "$" + dollars(data["amountCents"]), 32, "#FFFFFF", True, width=470)
    fields = [
        ("Posted", utc(data["postedAt"]).strftime("%d %b %Y   %H:%M:%S UTC")),
        ("From account", data["source"] or "Platform cash"),
        ("To account", data["destination"]),
        ("Operation ID", data["operationId"]),
        ("Journal ID", data["journalId"]),
        ("Receipt issued", utc(data["issuedAt"]).strftime("%d %b %Y   %H:%M:%S UTC")),
    ]
    if int(data.get("feeCents", 0)):
        total = int(data["amountCents"]) + int(data["feeCents"])
        fields.append(("Sender fee", "$" + dollars(data["feeCents"]) + "   /   Total debit $" + dollars(str(total))))
    if data["originalId"]:
        fields.append(("Original payment", data["originalId"]))
    for index, (key, value) in enumerate(fields):
        y = 322 + index*50
        text(page, 38, y, key, 10, MUTED)
        text(page, 187, y, value, 11)
        page.line(38, HEIGHT-y-17, 557, HEIGHT-y-17)
    box(page, 38, 682, 519, 64)
    text(page, 55, 707, "About this record", 11, GREEN, True)
    text(page, 55, 726, "This receipt confirms a posting. Any later refund or reversal has its own record.", 10)
    page.showPage()


def statement(page, data):
    balance = int(data["opening"])
    incoming = outgoing = 0
    rows = []
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(["Account ID", "Month UTC", "Posted UTC", "Operation ID", "Type",
                     "Credit USD", "Debit USD", "Balance USD"])
    prefix = [data["accountId"], data["month"]]
    writer.writerow(prefix + ["", "", "opening", "", "", dollars(balance, False)])
    for item in data["rows"]:
        amount = int(item["amount"])
        credit = item["side"] == "credit"
        incoming += amount if credit else 0
        outgoing += 0 if credit else amount
        balance += amount if credit else -amount
        when = utc(item["postedAt"])
        rows.append((when, item["type"], item["id"], amount, credit, balance))
        writer.writerow(prefix + [when.isoformat(), item["id"], item["type"],
                        dollars(amount, False) if credit else "",
                        "" if credit else dollars(amount, False), dollars(balance, False)])
    writer.writerow(prefix + ["", "", "closing", "", "", dollars(balance, False)])

    per_page = 15
    pages = max(1, (len(rows)+per_page-1)//per_page)
    month = datetime.strptime(data["month"], "%Y-%m").strftime("%B %Y")
    for index in range(pages):
        heading(page, month + " statement", index+1, pages)
        text(page, 38, 131, "Account    " + data["accountId"], 9, MUTED)
        text(page, 557, 131, utc(data["asOf"]).strftime("As of %d %b %Y   %H:%M UTC"), 9, MUTED, right=True)
        box(page, 38, 154, 519, 73)
        values = [("Opening", data["opening"]), ("Credits", incoming), ("Debits", outgoing), ("Closing", balance)]
        for k, (key, value) in enumerate(values):
            x = 50 + 129*k
            text(page, x, 180, key, 10, MUTED)
            text(page, x, 207, "$"+dollars(value), 14, GREEN, True, width=112)
        text(page, 38, 261, "Posted UTC", 9, MUTED, True)
        text(page, 132, 261, "Type / Operation ID", 9, MUTED, True)
        text(page, 423, 261, "Change (USD)", 9, MUTED, True, True)
        text(page, 557, 261, "Balance (USD)", 9, MUTED, True, True)
        if not rows:
            text(page, 38, 303, "No posted movements in this period.", 11, MUTED)
        for n, (when, kind, ref, amount, credit, running) in enumerate(rows[index*per_page:(index+1)*per_page]):
            y = 284 + 33*n
            page.line(38, HEIGHT-y+13, 557, HEIGHT-y+13)
            text(page, 38, y+4, when.strftime("%d %b  %H:%M"), 9)
            text(page, 132, y, kind.capitalize(), 9, bold=True)
            text(page, 132, y+11, ref, 7.4, MUTED, width=168)
            text(page, 423, y+4, ("+" if credit else "-")+dollars(amount), 10,
                 GREEN if credit else INK, right=True, width=116)
            text(page, 557, y+4, dollars(running), 10, right=True, width=126)
        text(page, 38, 771, f"{len(rows)} posted movements in this period. Reversals appear as separate entries.", 9, MUTED)
        page.showPage()
    return output.getvalue().encode("utf-8")


def encode(content):
    return base64.b64encode(content).decode("ascii")


if __name__ == "__main__":
    snapshot = json.load(sys.stdin)
    buffer = io.BytesIO()
    document = Canvas(buffer, pagesize=A4, pageCompression=1)
    document.setAuthor("Ledger simulation")
    spreadsheet = None
    if "receiptId" in snapshot:
        receipt(document, snapshot)
    else:
        spreadsheet = encode(statement(document, snapshot))
    document.save()
    json.dump({"pdf": encode(buffer.getvalue()), "csv": spreadsheet}, sys.stdout)
