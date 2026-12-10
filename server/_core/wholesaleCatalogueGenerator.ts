import { jsPDF } from "jspdf";

export type WholesaleCatalogueItem = {
  name: string;
  categoryName: string;
  wholesalePrice: string | number;
  images?: string[];
};

type CatalogueImage = { bytes: Uint8Array; format: "PNG" | "JPEG" } | null;

async function loadCatalogueImage(url: string): Promise<CatalogueImage> {
  if (!/^https?:\/\//i.test(url) && !url.startsWith("data:image/")) return null;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const lowerUrl = url.toLowerCase();
    const format = contentType.includes("png") || lowerUrl.includes(".png")
      ? "PNG"
      : contentType.includes("jpeg") || contentType.includes("jpg") || lowerUrl.includes(".jpg") || lowerUrl.includes(".jpeg")
        ? "JPEG"
        : null;
    if (!format) return null;

    return { bytes: new Uint8Array(await response.arrayBuffer()), format };
  } catch {
    return null;
  }
}

function formatMoney(value: string | number) {
  return `Rs. ${Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/**
 * Creates a simple customer-facing wholesale catalogue. It intentionally
 * contains no stock, order, margin, commission, or private business data.
 */
export async function generateWholesaleCataloguePDF(input: {
  title: string;
  products: WholesaleCatalogueItem[];
}): Promise<Buffer> {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;
  const gap = 6;
  const cardWidth = (pageWidth - margin * 2 - gap) / 2;
  const cardHeight = 101;
  const usableBottom = pageHeight - 18;
  const imageCache = new Map<string, Promise<CatalogueImage>>();

  // Start remote image requests together, so a catalogue with many products
  // does not wait for every image one by one.
  for (const url of new Set(input.products.map(product => product.images?.[0]).filter(Boolean) as string[])) {
    imageCache.set(url, loadCatalogueImage(url));
  }

  const drawPageHeader = () => {
    doc.setFillColor(20, 62, 105);
    doc.rect(0, 0, pageWidth, 27, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.text("PATEL ELECTRICALS", margin, 12);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.text(`Wholesale Catalogue - ${input.title}`, margin, 18);
    doc.text("Phone / WhatsApp: +91 8780657095", pageWidth - margin, 18, { align: "right" });
    doc.setTextColor(32, 42, 56);
  };

  const newPage = () => {
    doc.addPage();
    drawPageHeader();
    return 35;
  };

  drawPageHeader();
  let y = 35;
  let column = 0;

  const productsByCategory = new Map<string, WholesaleCatalogueItem[]>();
  for (const product of input.products) {
    const category = product.categoryName || "General";
    productsByCategory.set(category, [...(productsByCategory.get(category) || []), product]);
  }

  for (const [categoryName, products] of productsByCategory) {
    // Keep the category heading with at least one product card instead of
    // leaving a heading alone at the bottom of a page.
    if (y + 12 + cardHeight > usableBottom) {
      y = newPage();
      column = 0;
    }
    if (column === 1) {
      y += cardHeight + gap;
      column = 0;
    }

    doc.setFillColor(239, 246, 255);
    doc.roundedRect(margin, y, pageWidth - margin * 2, 9, 2, 2, "F");
    doc.setTextColor(20, 62, 105);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.text(categoryName, margin + 4, y + 5.9);
    doc.setTextColor(32, 42, 56);
    y += 13;

    for (const product of products) {
      if (y + cardHeight > usableBottom) {
        y = newPage();
        column = 0;
      }

      const x = margin + column * (cardWidth + gap);
      doc.setDrawColor(215, 222, 230);
      doc.setFillColor(255, 255, 255);
      doc.roundedRect(x, y, cardWidth, cardHeight, 2, 2, "FD");

      const imageX = x + 6;
      const imageY = y + 6;
      const imageWidth = cardWidth - 12;
      const imageHeight = 61;
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(imageX, imageY, imageWidth, imageHeight, 1.5, 1.5, "F");

      const imageUrl = product.images?.[0];
      const image = imageUrl ? await imageCache.get(imageUrl) : null;
      if (image) {
        try {
          const properties = doc.getImageProperties(image.bytes as any);
          const ratio = properties.width / properties.height;
          let drawWidth = imageWidth - 4;
          let drawHeight = drawWidth / ratio;
          if (drawHeight > imageHeight - 4) {
            drawHeight = imageHeight - 4;
            drawWidth = drawHeight * ratio;
          }
          doc.addImage(
            image.bytes as any,
            image.format,
            imageX + (imageWidth - drawWidth) / 2,
            imageY + (imageHeight - drawHeight) / 2,
            drawWidth,
            drawHeight,
          );
        } catch {
          // The card remains clean even if a single product image is invalid.
        }
      } else {
        doc.setTextColor(148, 163, 184);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(8);
        doc.text("Photo not available", x + cardWidth / 2, imageY + imageHeight / 2, { align: "center" });
        doc.setTextColor(32, 42, 56);
      }

      const nameLines = doc.splitTextToSize(product.name, cardWidth - 12).slice(0, 2);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(9.5);
      doc.setTextColor(32, 42, 56);
      doc.text(nameLines, x + 6, y + 74);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text("Wholesale Price", x + 6, y + 89);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(12);
      doc.setTextColor(4, 120, 87);
      doc.text(formatMoney(product.wholesalePrice), x + cardWidth - 6, y + 89, { align: "right" });
      doc.setTextColor(32, 42, 56);

      if (column === 0) {
        column = 1;
      } else {
        column = 0;
        y += cardHeight + gap;
      }
    }

    if (column === 1) {
      column = 0;
      y += cardHeight + gap;
    }
  }

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setDrawColor(226, 232, 240);
    doc.line(margin, pageHeight - 13, pageWidth - margin, pageHeight - 13);
    doc.setTextColor(100, 116, 139);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.text("Wholesale Catalogue - Patel Electricals", margin, pageHeight - 8);
    doc.text(`Page ${page} of ${pageCount}`, pageWidth - margin, pageHeight - 8, { align: "right" });
  }

  return Buffer.from(doc.output("arraybuffer"));
}
