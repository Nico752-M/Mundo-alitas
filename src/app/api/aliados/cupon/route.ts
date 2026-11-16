import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { query, run, ts, withTransaction } from "@/lib/oracle";

const schema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{4,32}$/),
  nombre: z.string().trim().min(2).max(100),
  whatsapp: z.string().trim().min(7).max(30).regex(/^[+\d\s().-]+$/, "Ingresa un WhatsApp válido.")
});

type AliadoRow = { id: string; nombre: string; descuento: number };
type CuponRow = {
  token: string;
  nombre_cliente: string;
  creado_en: string;
  aliado_nombre: string;
  descuento: number;
};

export async function POST(request: Request) {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Revisa los datos." }, { status: 400 });
  }

  const { codigo, nombre } = parsed.data;
  const whatsapp = parsed.data.whatsapp.replace(/[^\d]/g, "");
  if (whatsapp.length < 7) return NextResponse.json({ error: "Ingresa un WhatsApp válido." }, { status: 400 });

  try {
    const outcome = await withTransaction(async (conn) => {
      // Bloquea al aliado para que dos solicitudes iguales no creen dos cupones.
      const aliados = await query<AliadoRow>(
        conn,
        `SELECT id, nombre, descuento FROM aliados WHERE codigo = :v_codigo AND active = 1 FOR UPDATE`,
        { v_codigo: codigo }
      );
      const aliado = aliados[0];
      if (!aliado) return { ok: false as const };

      // Si ya tiene un cupón activo, se le devuelve ese mismo.
      const existentes = await query<CuponRow>(
        conn,
        `SELECT c.token, c.nombre_cliente, ${ts("c.creado_en")} AS creado_en,
                a.nombre AS aliado_nombre, a.descuento AS descuento
           FROM cupones_aliados c
           JOIN aliados a ON a.id = c.aliado_id
          WHERE c.whatsapp_normalizado = :v_wa AND c.estado = 'ACTIVO'
          ORDER BY c.creado_en DESC
          FETCH FIRST 1 ROWS ONLY`,
        { v_wa: whatsapp }
      );
      if (existentes[0]) return { ok: true as const, existing: true, cupon: existentes[0] };

      const token = randomUUID();
      await run(
        conn,
        `INSERT INTO cupones_aliados (id, aliado_id, token, nombre_cliente, whatsapp, whatsapp_normalizado)
         VALUES (:v_id, :v_aliado, :v_token, :v_nombre, :v_wa, :v_wa)`,
        { v_id: randomUUID(), v_aliado: aliado.id, v_token: token, v_nombre: nombre, v_wa: whatsapp }
      );

      return {
        ok: true as const,
        existing: false,
        cupon: {
          token,
          nombre_cliente: nombre,
          creado_en: new Date().toISOString(),
          aliado_nombre: aliado.nombre,
          descuento: aliado.descuento
        }
      };
    });

    if (!outcome.ok) {
      return NextResponse.json({ error: "El establecimiento no existe o está desactivado." }, { status: 404 });
    }

    return NextResponse.json({
      coupon: {
        token: outcome.cupon.token,
        nombre: outcome.cupon.nombre_cliente,
        aliado: outcome.cupon.aliado_nombre,
        descuento: outcome.cupon.descuento,
        creado_en: outcome.cupon.creado_en
      },
      existing: outcome.existing,
      message: outcome.existing ? "Ya tenías un cupón activo. Te mostramos el mismo." : ""
    });
  } catch (error) {
    console.error("Aliados cupón:", error);
    return NextResponse.json({ error: "No fue posible generar el cupón." }, { status: 500 });
  }
}