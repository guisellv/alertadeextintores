
const express = require('express');
const router = express.Router();

const pool = require('../db');
const { asegurarEsquema } = require('../esquema');
const { dispararAvisoNuevo } = require('../disparar-aviso');


// Antes de cualquier ruta: asegurar que existan las columnas nuevas
router.use(async (req, res, next) => {
    try {
        await asegurarEsquema();
        next();
    } catch (error) {
        console.error(error);
        res.status(500).json({ mensaje: 'Error al conectar con la base de datos' });
    }
});


// Calcular el estado según la fecha de vencimiento
function calcularEstado(fechaVencimiento) {
    const hoy = new Date();
    const vencimiento = new Date(fechaVencimiento);

    const diferencia = vencimiento - hoy;
    const diasRestantes = Math.ceil(
        diferencia / (1000 * 60 * 60 * 24)
    );

    if (diasRestantes < 0) {
        return 'vencido';
    }

    if (diasRestantes <= 30) {
        return 'próximo a vencer';
    }

    return 'vigente';
}


// Obtener todos los extintores
router.get('/', async (req, res) => {
    try {
        const resultado = await pool.query(
            'SELECT * FROM extintores ORDER BY id'
        );

        const extintores = resultado.rows.map(extintor => {

            // Si está marcado como vacío, mantenemos ese estado
            if (extintor.estado === 'vacío') {
                return extintor;
            }

            // Si no está vacío, calculamos el estado automáticamente
            extintor.estado = calcularEstado(
                extintor.fecha_vencimiento
            );

            return extintor;
        });

        res.json(extintores);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            mensaje: 'Error al obtener los extintores'
        });
    }
});


// Registrar un nuevo extintor
router.post('/', async (req, res) => {
    try {
        const {
            codigo,
            tipo,
            ubicacion,
            capacidad,
            fecha_vencimiento,
            ultima_mantencion,
            observaciones
        } = req.body;

        // Los campos opcionales vacíos del formulario llegan como "":
        // PostgreSQL no acepta "" como fecha o número, así que se guardan como NULL
        const vacioANull = valor => (valor === '' || valor === undefined ? null : valor);

        // El código no puede repetirse (sin importar mayúsculas ni espacios)
        const codigoLimpio = String(codigo || '').trim();

        if (!codigoLimpio) {
            return res.status(400).json({
                mensaje: 'El código del extintor es obligatorio'
            });
        }

        const repetido = await pool.query(
            'SELECT 1 FROM extintores WHERE UPPER(TRIM(codigo)) = UPPER($1) LIMIT 1',
            [codigoLimpio]
        );

        if (repetido.rows.length > 0) {
            return res.status(409).json({
                mensaje: `Ya existe un extintor con el código "${codigoLimpio}"`
            });
        }

        // El estado se calcula automáticamente
        const estado = calcularEstado(fecha_vencimiento);

        const resultado = await pool.query(
            `INSERT INTO extintores
            (codigo, ubicacion, capacidad, fecha_vencimiento,
             ultima_mantencion, estado, observaciones,
             creado_por, tipo, creado_en, aviso_nuevo_enviado)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), FALSE)
            RETURNING *`,
            [
                codigoLimpio,
                ubicacion,
                vacioANull(capacidad),
                fecha_vencimiento,
                vacioANull(ultima_mantencion),
                estado,
                vacioANull(observaciones),
                req.usuario.usuario, // quien inició sesión
                vacioANull(typeof tipo === 'string' ? tipo.trim() : tipo)
            ]
        );

        // Pedir el correo de aviso a GitHub y contarle a la página cómo resultó
        const aviso = await dispararAvisoNuevo();

        res.status(201).json({ ...resultado.rows[0], aviso });

    } catch (error) {
        // Por si dos personas guardan el mismo código al mismo tiempo
        if (error.code === '23505') {
            return res.status(409).json({
                mensaje: 'Ya existe un extintor con ese código'
            });
        }

        console.error(error);

        res.status(500).json({
            mensaje: 'Error al registrar el extintor'
        });
    }
});


// Marcar un extintor como vacío
router.put('/:id/vacio', async (req, res) => {
    try {
        const { id } = req.params;

        const resultado = await pool.query(
            `UPDATE extintores
             SET estado = 'vacío'
             WHERE id = $1
             RETURNING *`,
            [id]
        );

        if (resultado.rows.length === 0) {
            return res.status(404).json({
                mensaje: 'Extintor no encontrado'
            });
        }

        res.json(resultado.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            mensaje: 'Error al marcar el extintor como vacío'
        });
    }
});


// Volver un extintor al estado automático
router.put('/:id/automatico', async (req, res) => {
    try {
        const { id } = req.params;

        const resultado = await pool.query(
            `UPDATE extintores
             SET estado = CASE
                WHEN fecha_vencimiento < CURRENT_DATE
                    THEN 'vencido'
                WHEN fecha_vencimiento <= CURRENT_DATE + INTERVAL '30 days'
                    THEN 'próximo a vencer'
                ELSE 'vigente'
             END
             WHERE id = $1
             RETURNING *`,
            [id]
        );

        if (resultado.rows.length === 0) {
            return res.status(404).json({
                mensaje: 'Extintor no encontrado'
            });
        }

        res.json(resultado.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            mensaje: 'Error al actualizar el estado'
        });
    }
});


// Editar los datos de un extintor
router.put('/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const {
            codigo,
            tipo,
            ubicacion,
            capacidad,
            fecha_vencimiento,
            ultima_mantencion,
            observaciones
        } = req.body;

        const vacioANull = valor => (valor === '' || valor === undefined ? null : valor);

        const codigoLimpio = String(codigo || '').trim();

        if (!codigoLimpio) {
            return res.status(400).json({
                mensaje: 'El código del extintor es obligatorio'
            });
        }

        if (!fecha_vencimiento) {
            return res.status(400).json({
                mensaje: 'La fecha de vencimiento es obligatoria'
            });
        }

        // El código no puede ser igual al de OTRO extintor
        const repetido = await pool.query(
            `SELECT 1 FROM extintores
             WHERE UPPER(TRIM(codigo)) = UPPER($1) AND id <> $2
             LIMIT 1`,
            [codigoLimpio, id]
        );

        if (repetido.rows.length > 0) {
            return res.status(409).json({
                mensaje: `Ya existe un extintor con el código "${codigoLimpio}"`
            });
        }

        // Si estaba marcado como vacío se mantiene así;
        // si no, el estado se recalcula con la nueva fecha
        const resultado = await pool.query(
            `UPDATE extintores
             SET codigo = $1,
                 tipo = $2,
                 ubicacion = $3,
                 capacidad = $4,
                 fecha_vencimiento = $5,
                 ultima_mantencion = $6,
                 observaciones = $7,
                 estado = CASE WHEN estado = 'vacío' THEN estado ELSE $8 END
             WHERE id = $9
             RETURNING *`,
            [
                codigoLimpio,
                vacioANull(typeof tipo === 'string' ? tipo.trim() : tipo),
                ubicacion,
                vacioANull(capacidad),
                fecha_vencimiento,
                vacioANull(ultima_mantencion),
                vacioANull(observaciones),
                calcularEstado(fecha_vencimiento),
                id
            ]
        );

        if (resultado.rows.length === 0) {
            return res.status(404).json({
                mensaje: 'Extintor no encontrado'
            });
        }

        res.json(resultado.rows[0]);

    } catch (error) {
        if (error.code === '23505') {
            return res.status(409).json({
                mensaje: 'Ya existe un extintor con ese código'
            });
        }

        console.error(error);

        res.status(500).json({
            mensaje: 'Error al editar el extintor'
        });
    }
});


// Eliminar un extintor
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const resultado = await pool.query(
            'DELETE FROM extintores WHERE id = $1 RETURNING *',
            [id]
        );

        if (resultado.rows.length === 0) {
            return res.status(404).json({
                mensaje: 'Extintor no encontrado'
            });
        }

        // Borrar también el registro de avisos de ese extintor
        await pool.query(
            'DELETE FROM alertas_enviadas WHERE extintor_id = $1',
            [id]
        );

        res.json({ mensaje: 'Extintor eliminado' });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            mensaje: 'Error al eliminar el extintor'
        });
    }
});


module.exports = router;

