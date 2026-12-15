"""Cámara de los ambientes del visualizador.

Perspectiva sin cabeceo ni inclinación (las verticales de la foto son verticales), pero con un
giro horizontal opcional: la habitación puede estar vista en diagonal, como en el living.

Coordenadas de la habitación en cm, las mismas de la grilla de placas:
  U: a lo largo de la pared del fondo, hacia la derecha;
  D: hacia la cámara (la pared del fondo está en D = Dfondo, el piso más cercano tiene D grande);
  Y: altura sobre el piso.

cam = {
  cx, yh:  centro horizontal y horizonte, en px de la foto completa;
  f:       distancia focal en px;
  h:       altura de la cámara sobre el piso, en cm;
  giro:    grados que está girada la habitación (+: la pared del fondo se aleja hacia la izquierda
           y las juntas que van hacia el fondo fugan a la derecha del centro). 0 si se omite;
  origen:  [U0, D0], dónde está el punto (U=0, D=0) respecto del pie de la cámara, en los ejes de
           la habitación. Con origen calibrado, las juntas de una placa de 60 cm caen sobre las
           juntas del piso de la foto.
}
"""
import numpy as np


def _k(cam):
    return np.array([[cam['f'], 0, cam['cx']], [0, cam['f'], cam['yh']], [0, 0, 1.0]])


def _giro(cam):
    g = np.radians(cam.get('giro', 0.0))
    return np.cos(g), np.sin(g)


def _origen(cam):
    U0, D0 = cam.get('origen', (0.0, 0.0))
    return float(U0), float(D0)


# En la cámara: x a la derecha, y hacia abajo, z hacia adelante; el piso está en y = h.
#   eje U = (cos, 0, -sin)   eje D = (-sin, 0, -cos)   eje Y = (0, -1, 0)

def piso(cam):
    """Matriz (U, D, 1) del piso -> píxel."""
    c, s = _giro(cam)
    U0, D0 = _origen(cam)
    A = np.array([[c, -s, U0 * c - D0 * s],
                  [0, 0, cam['h']],
                  [-s, -c, -U0 * s - D0 * c]])
    return _k(cam) @ A


def fondo(cam, Df):
    """Matriz (U, Y, 1) de la pared del fondo (D = Df) -> píxel."""
    c, s = _giro(cam)
    U0, D0 = _origen(cam)
    D = Df + D0
    A = np.array([[c, 0, U0 * c - D * s],
                  [0, -1, cam['h']],
                  [-s, 0, -U0 * s - D * c]])
    return _k(cam) @ A


def costado(cam, Uc):
    """Matriz (D, Y, 1) de una pared del costado (U = Uc) -> píxel."""
    c, s = _giro(cam)
    U0, D0 = _origen(cam)
    U = Uc + U0
    A = np.array([[-s, 0, U * c - D0 * s],
                  [0, -1, cam['h']],
                  [-c, 0, -U * s - D0 * c]])
    return _k(cam) @ A


def proyectar(H, a, b):
    """Aplica la matriz H a puntos (a, b) (escalares o arrays): devuelve (x, y)."""
    a = np.asarray(a, np.float64)
    b = np.asarray(b, np.float64)
    w = H[2, 0] * a + H[2, 1] * b + H[2, 2]
    return (H[0, 0] * a + H[0, 1] * b + H[0, 2]) / w, (H[1, 0] * a + H[1, 1] * b + H[1, 2]) / w


def u_en_linea(H, x, v):
    """Sobre un plano, la u del punto con coordenada v cuya imagen cae en la columna x."""
    # x * (H20 u + H21 v + H22) = H00 u + H01 v + H02
    return (H[0, 1] * v + H[0, 2] - x * (H[2, 1] * v + H[2, 2])) / (x * H[2, 0] - H[0, 0])
