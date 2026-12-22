import bcrypt from 'bcryptjs';
import { db } from '../store/index.js';
import { firmarToken } from '../middleware/auth.js';
import { PRODUCCION, LITE } from '../config/env.js';
import { badRequest, noAutorizado } from '../utils/errores.js';
import { comparar, crearUsuario, actualizarUsuario, publico } from '../services/usuarios.js';

const HASH_FALSO = bcrypt.hashSync('no-es-una-clave', 10); 

const setCookieSesion = (res, token) => {
  res.cookie('sb_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000, secure: PRODUCCION });
};

export const login = async (req, res) => {
  const { email, password } = req.body ?? {};
  // Tienen que ser texto: si llega un objeto ({"$ne": ""}) se rechaza (inyección NoSQL).
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    throw badRequest('Faltan credenciales.');
  }
  const u = await db.users.findOne({ email: email.trim().toLowerCase() });
  const ok = await comparar(password, u?.passwordHash ?? HASH_FALSO);
  if (!u || !ok || u.activo === false) throw noAutorizado('Credenciales inválidas');
  if (LITE && u.rol === 'admin') throw noAutorizado('Esta cuenta no puede ingresar por esta dirección.'); // el admin entra solo por el panel completo
  const token = firmarToken(u);
  setCookieSesion(res, token);
  res.json({ token, user: publico(u) });
};

export const register = async (req, res) => {
  const { nombre, email, password, direccion, telefono } = req.body ?? {};
  const u = await crearUsuario({ nombre, email, password, rol: 'cliente', direccion, telefono });
  const token = firmarToken({ _id: u._id, rol: u.rol, email: u.email });
  setCookieSesion(res, token);
  res.status(201).json({ token, user: u });
};

export const logout = (_req, res) => {
  res.clearCookie('sb_token');
  res.json({ ok: true });
};

export const me = async (req, res) => {
  res.json(publico(await db.users.get(req.usuario.id)));
};

export const updateMe = async (req, res) => {
  const { nombre, direccion, telefono, password } = req.body ?? {};
  res.json(await actualizarUsuario(req.usuario.id, { nombre, direccion, telefono, password }, { esAdmin: false }));
};
