import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { PRODUCTS } from '../data/products';
import type { Product } from '../types/product';

const LOCAL_STORAGE_KEY = 'turquesa_products_v1';
const MAX_IMAGE_DIMENSION = 1200;
const MAX_LOCAL_BASE64_BYTES = 500 * 1024;

interface SupabaseProductRow {
  id: string;
  name: string;
  size?: string | null;
  price: number | string;
  category: Product['category'];
  image: string;
  description?: string | null;
  badge?: string | null;
  in_stock?: boolean | null;
}

const mapRowToProduct = (item: SupabaseProductRow): Product => ({
  id: item.id,
  name: item.name,
  size: item.size?.trim() || undefined,
  price: Number(item.price),
  category: item.category,
  image: item.image,
  description: item.description?.trim() || undefined,
  badge: item.badge?.trim() || undefined,
  inStock: item.in_stock ?? true,
});

// Initialize local storage if not present
const getStoredLocalProducts = (): Product[] => {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(PRODUCTS));
      return PRODUCTS;
    }
    return JSON.parse(raw);
  } catch (e) {
    console.error('Error reading from localStorage', e);
    return PRODUCTS;
  }
};

const saveLocalProducts = (products: Product[], throwOnError = false) => {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(products));
  } catch (e) {
    console.error('Error saving to localStorage', e);
    if (throwOnError) {
      throw new Error(
        'No se pudo guardar en el almacenamiento local del navegador (espacio lleno). Usa una imagen más liviana o verifica la conexión con Supabase.'
      );
    }
  }
};

// Compress image using canvas to keep uploads fast and prevent localStorage quota errors
const compressImage = (file: File): Promise<{ blob: Blob; ext: string; mime: string }> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;
      if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
        const scale = MAX_IMAGE_DIMENSION / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('No se pudo procesar la imagen seleccionada.'));
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error('No se pudo comprimir la imagen seleccionada.'));
            return;
          }
          resolve({ blob, ext: 'webp', mime: 'image/webp' });
        },
        'image/webp',
        0.82
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('El archivo seleccionado no es una imagen válida.'));
    };

    img.src = objectUrl;
  });
};

// Convert Blob/File to base64 for pure local mode (when Supabase is not configured)
const blobToBase64 = (blob: Blob): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(blob);
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = (error) => reject(error);
  });
};

const formatSupabaseError = (action: string, message: string): Error => {
  const lower = message.toLowerCase();
  if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('fetch')) {
    return new Error(
      `No se pudo conectar con Supabase al ${action}. Verifica que el proyecto de Supabase esté activo (no pausado) y que VITE_SUPABASE_URL sea correcta.`
    );
  }
  return new Error(`Error de Supabase al ${action}: ${message}`);
};

export const productService = {
  // 1. Fetch all products
  async getAll(): Promise<Product[]> {
    if (isSupabaseConfigured && supabase) {
      try {
        const { data, error } = await supabase
          .from('products')
          .select('*')
          .order('created_at', { ascending: false });

        if (error) {
          console.warn('Supabase fetch error, fallback to local:', error.message);
          return getStoredLocalProducts();
        }

        if (data && data.length > 0) {
          const mapped = data.map((item) => mapRowToProduct(item as SupabaseProductRow));
          saveLocalProducts(mapped);
          return mapped;
        }

        // If table is empty, return initial catalog
        return getStoredLocalProducts();
      } catch (err) {
        console.error('Unexpected error in Supabase fetch:', err);
        return getStoredLocalProducts();
      }
    }

    // Default to localStorage
    return getStoredLocalProducts();
  },

  // 2. Upload image (to Supabase Storage when configured, compressed base64 in local mode)
  async uploadImage(file: File): Promise<string> {
    if (!file.type.startsWith('image/')) {
      throw new Error('Solo se permiten archivos de imagen (JPG, PNG o WebP).');
    }

    let uploadBody: Blob = file;
    let fileExt = file.name.split('.').pop()?.toLowerCase() || 'jpg';
    let contentType = file.type;

    try {
      const compressed = await compressImage(file);
      uploadBody = compressed.blob;
      fileExt = compressed.ext;
      contentType = compressed.mime;
    } catch (e) {
      console.warn('Image compression skipped, using original file:', e);
    }

    if (isSupabaseConfigured && supabase) {
      const fileName = `${Date.now()}-${Math.random().toString(36).substring(2)}.${fileExt}`;
      const filePath = `products/${fileName}`;

      const { error: uploadError } = await supabase.storage
        .from('product-images')
        .upload(filePath, uploadBody, {
          cacheControl: '3600',
          upsert: false,
          contentType,
        });

      if (uploadError) {
        throw formatSupabaseError('subir la imagen', uploadError.message);
      }

      const { data } = supabase.storage
        .from('product-images')
        .getPublicUrl(filePath);

      return data.publicUrl;
    }

    if (uploadBody.size > MAX_LOCAL_BASE64_BYTES) {
      throw new Error(
        'La imagen es demasiado grande para guardarla en modo local. Reduce su tamaño o configura Supabase.'
      );
    }

    return await blobToBase64(uploadBody);
  },

  // 3. Create product
  async create(newProduct: Omit<Product, 'id'>, imageFile?: File): Promise<Product> {
    let imageUrl = newProduct.image;

    if (imageFile) {
      imageUrl = await this.uploadImage(imageFile);
    }

    if (!imageUrl || imageUrl.startsWith('blob:')) {
      throw new Error('No se pudo procesar la fotografía del producto. Intenta seleccionarla de nuevo.');
    }

    const generatedId = `prod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const productToSave: Product = {
      ...newProduct,
      id: generatedId,
      image: imageUrl,
      name: newProduct.name.trim(),
      size: newProduct.size?.trim() || undefined,
      description: newProduct.description?.trim() || undefined,
      badge: newProduct.badge?.trim() || undefined,
      inStock: newProduct.inStock ?? true,
    };

    let savedProduct = productToSave;

    if (isSupabaseConfigured && supabase) {
      const { data, error } = await supabase
        .from('products')
        .insert([
          {
            id: productToSave.id,
            name: productToSave.name,
            size: productToSave.size || null,
            price: productToSave.price,
            category: productToSave.category,
            image: productToSave.image,
            description: productToSave.description || null,
            badge: productToSave.badge || null,
            in_stock: productToSave.inStock,
          },
        ])
        .select()
        .single();

      if (error) {
        throw formatSupabaseError('crear el producto', error.message);
      }

      if (data) {
        savedProduct = mapRowToProduct(data as SupabaseProductRow);
      }
    }

    // Keep localStorage cache in sync (only throw if operating purely locally)
    const current = getStoredLocalProducts().filter((p) => p.id !== savedProduct.id);
    const updated = [savedProduct, ...current];
    saveLocalProducts(updated, !(isSupabaseConfigured && supabase));

    return savedProduct;
  },

  // 4. Update product
  async update(id: string, updates: Partial<Product>, imageFile?: File): Promise<Product> {
    let imageUrl = updates.image;

    if (imageFile) {
      imageUrl = await this.uploadImage(imageFile);
    }

    if (imageUrl && imageUrl.startsWith('blob:')) {
      throw new Error('No se pudo procesar la fotografía del producto. Intenta seleccionarla de nuevo.');
    }

    const finalUpdates: Partial<Product> = {
      ...updates,
      ...(imageUrl !== undefined ? { image: imageUrl } : {}),
    };

    let savedProduct: Product | undefined;

    if (isSupabaseConfigured && supabase) {
      const dbUpdates: Record<string, unknown> = {};
      if (finalUpdates.name !== undefined) dbUpdates.name = finalUpdates.name.trim();
      if ('size' in finalUpdates) dbUpdates.size = finalUpdates.size?.trim() || null;
      if (finalUpdates.price !== undefined) dbUpdates.price = Number(finalUpdates.price);
      if (finalUpdates.category !== undefined) dbUpdates.category = finalUpdates.category;
      if (finalUpdates.image !== undefined) dbUpdates.image = finalUpdates.image;
      if ('description' in finalUpdates) dbUpdates.description = finalUpdates.description?.trim() || null;
      if ('badge' in finalUpdates) dbUpdates.badge = finalUpdates.badge?.trim() || null;
      if (finalUpdates.inStock !== undefined) dbUpdates.in_stock = finalUpdates.inStock;

      const { data, error } = await supabase
        .from('products')
        .update(dbUpdates)
        .eq('id', id)
        .select()
        .single();

      if (error) {
        throw formatSupabaseError('actualizar el producto', error.message);
      }

      if (data) {
        savedProduct = mapRowToProduct(data as SupabaseProductRow);
      }
    }

    // Update local storage cache cleanly without wiping untouched optional fields
    const current = getStoredLocalProducts();
    let updated: Product[];

    if (savedProduct) {
      const exists = current.some((p) => p.id === id);
      updated = exists
        ? current.map((p) => (p.id === id ? savedProduct! : p))
        : [savedProduct, ...current];
    } else {
      updated = current.map((p) => {
        if (p.id !== id) return p;
        const merged: Product = { ...p, ...finalUpdates };
        if ('badge' in finalUpdates) {
          if (!finalUpdates.badge?.trim()) {
            delete merged.badge;
          } else {
            merged.badge = finalUpdates.badge.trim();
          }
        }
        if ('size' in finalUpdates) {
          if (!finalUpdates.size?.trim()) {
            delete merged.size;
          } else {
            merged.size = finalUpdates.size.trim();
          }
        }
        if ('description' in finalUpdates) {
          if (!finalUpdates.description?.trim()) {
            delete merged.description;
          } else {
            merged.description = finalUpdates.description.trim();
          }
        }
        return merged;
      });
      savedProduct = updated.find((p) => p.id === id);
    }

    saveLocalProducts(updated, !(isSupabaseConfigured && supabase));

    if (!savedProduct) throw new Error('Producto no encontrado.');
    return savedProduct;
  },

  // 5. Delete product
  async delete(id: string): Promise<void> {
    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from('products').delete().eq('id', id);
      if (error) {
        throw formatSupabaseError('eliminar el producto', error.message);
      }
    }

    // Update local storage cache
    const current = getStoredLocalProducts();
    const updated = current.filter((p) => p.id !== id);
    saveLocalProducts(updated);
  },

  // 6. Reset to default catalog
  resetToDefaults(): Product[] {
    saveLocalProducts(PRODUCTS, true);
    return PRODUCTS;
  },
};
