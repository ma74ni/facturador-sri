'use client';

import { useState, useEffect } from 'react';

import { Button } from '@/components/ui/button';

import { IconButton, FormField, FieldError } from '@facturador-sri/ui';

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

import { Input } from '@/components/ui/input';

import { NumberInput } from '@/components/ui/number-input';

import { Label } from '@/components/ui/label';

import { SearchableSelect } from '@/components/ui/searchable-select';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

import { CreateInvoiceDto, InvoiceItemDto } from '@/lib/api/invoices';
import { PAYMENT_METHODS } from '@/lib/sri-catalogs';

import { Customer, CreateCustomerDto } from '@/lib/api/customers';

import { Product, CreateProductDto, PRODUCT_CODE_MAX_LENGTH } from '@/lib/api/products';

import { Establishment } from '@/lib/api/establishments';

import { Info, Trash2 } from 'lucide-react';
import { CustomerDialog } from '@/components/customers/customer-dialog';

import { CustomerInfoCard } from '@/components/customers/customer-info-card';

import { ProductDialog } from '@/components/products/product-dialog';

import { useToast } from '@/hooks/use-toast';

import { useCreateCustomer, useUpdateCustomer } from '@/lib/hooks/use-customers';

import { useCreateProduct } from '@/lib/hooks/use-products';

import { useTaxCodes, getTaxLabel, getTaxPercentage } from '@/lib/hooks/use-tax-codes';

import { useCertificateStatus } from '@/lib/hooks/use-certificate';

import { CertificateRequiredDialog } from '@/components/shared/certificate-required-dialog';

import { formatCurrency } from '@/lib/utils/formatters';

import {
  calculateLine,
  priceWithVat,
  priceWithoutVat,
  UNIT_PRICE_DECIMALS,
} from '@/lib/utils/invoice-line-math';

import { useAuth } from '@/lib/context/auth-context';

import { chargesVat, rimpeLegendFor, VAT_FILING_PERIOD_LABELS } from '@/lib/api/company';

interface InvoiceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (data: CreateInvoiceDto) => Promise<void>;
  customers: Customer[];
  products: Product[];
  establishments: Establishment[];
}

interface InvoiceItemWithCalc extends InvoiceItemDto {
  taxPercentageCode?: string;
  /** cantidad × precio, antes del descuento. */
  subtotal: number;
  /** Base imponible de la línea, redondeada como la emite la API. */
  taxBase: number;
  taxValue: number;
  total: number;
}

// Fecha LOCAL del navegador (asumido Ecuador) en formato YYYY-MM-DD — NO
// new Date().toISOString() (UTC): después de las 19:00 hora Ecuador (UTC-5)
// toISOString() ya cayó en el día siguiente y precargaba mal la fecha.
const getTodayLocalDateString = (): string => {
  const now = new Date();
  const year = now.getFullYear();
  const month = (now.getMonth() + 1).toString().padStart(2, '0');
  const day = now.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// Helper function to get customer display name
const getCustomerDisplayName = (customer: Customer): string => {
  if (customer.businessName) {
    return customer.businessName;
  }
  if (customer.firstName && customer.lastName) {
    return `${customer.firstName} ${customer.lastName}`;
  }
  if (customer.firstName) {
    return customer.firstName;
  }
  if (customer.lastName) {
    return customer.lastName;
  }
  return customer.identification;
};

export function InvoiceDialog({
  open,
  onOpenChange,
  onSave,
  customers,
  products,
  establishments,
}: InvoiceDialogProps) {
  const { toast } = useToast();
  const { company } = useAuth();
  // Un negocio popular del RIMPE vende con IVA 0%: la API lo emite así y la vista previa lo muestra.
  const sellsWithoutVat = !chargesVat(company?.taxRegime);
  const rimpeLegend = rimpeLegendFor(company?.taxRegime);
  const createCustomerMutation = useCreateCustomer();
  const updateCustomerMutation = useUpdateCustomer();
  const createProductMutation = useCreateProduct();
  const { data: taxCodesData, isLoading: taxCodesLoading } = useTaxCodes();
  const { data: certificateStatus } = useCertificateStatus();
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [selectedCustomer, setSelectedCustomer] = useState<string>('');
  const [selectedEstablishment, setSelectedEstablishment] = useState<string>('');
  const [selectedEmissionPoint, setSelectedEmissionPoint] = useState<string>('');
  const [issueDate, setIssueDate] = useState<string>(getTodayLocalDateString);
  const [items, setItems] = useState<InvoiceItemWithCalc[]>([]);
  const [paymentMethod, setPaymentMethod] = useState<string>('01');

  // Item being added
  const [selectedProduct, setSelectedProduct] = useState<string>('');

  // Nested dialogs
  const [showCustomerDialog, setShowCustomerDialog] = useState(false);
  const [showProductDialog, setShowProductDialog] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [showCertificateDialog, setShowCertificateDialog] = useState(false);

  const selectedEstablishmentData = establishments.find((e) => e.id === selectedEstablishment);
  const emissionPoints = selectedEstablishmentData?.emissionPoints || [];

  // Get selected customer
  const selectedCustomerData = customers.find((c) => c.id === selectedCustomer);

  useEffect(() => {
    if (!open) {
      // Reset form
      setSelectedCustomer('');
      setSelectedEstablishment('');
      setSelectedEmissionPoint('');
      setIssueDate(getTodayLocalDateString());
      setItems([]);
      setPaymentMethod('01');
      setSelectedProduct('');
      setErrors({});
      setEditingCustomer(null);
    }
  }, [open]);

  const ivaPercentageOf = (item: Pick<InvoiceItemWithCalc, 'taxPercentageCode'>): number =>
    getTaxPercentage(taxCodesData?.taxCodes || [], item.taxPercentageCode ?? '');

  /**
   * La línea con sus totales recalculados (al agregarla o al editar cantidad, precio o
   * descuento). Mismo redondeo que la API, así el total que se ve es el que se emite.
   */
  const withTotals = (item: InvoiceItemWithCalc): InvoiceItemWithCalc => {
    const amounts = calculateLine({
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discount: item.discount ?? 0,
      ivaPercentage: ivaPercentageOf(item),
    });
    return {
      ...item,
      subtotal: amounts.gross,
      taxBase: amounts.taxBase,
      taxValue: amounts.ivaValue,
      total: amounts.total,
    };
  };

  /**
   * Elegir un producto lo agrega con cantidad 1; si ya está en la factura, suma uno a su cantidad.
   * La cantidad y el descuento se editan en la misma tabla.
   */
  const addProduct = (product: Product) => {
    // El SRI rechazaría la factura entera: mejor avisar antes de agregarlo.
    if (product.mainCode.length > PRODUCT_CODE_MAX_LENGTH) {
      setSelectedProduct('');
      setErrors((current) => ({
        ...current,
        items: `El código de "${product.name}" tiene más de ${PRODUCT_CODE_MAX_LENGTH} caracteres, el máximo que acepta el SRI. Acórtalo en Productos para poder facturarlo.`,
      }));
      return;
    }
    const existing = items.findIndex((item) => item.productId === product.id);
    if (existing >= 0) {
      updateItem(existing, { quantity: items[existing].quantity + 1 });
    } else {
      // Sin IVA, lo gravado pasa a 0%; lo no objeto y lo exento quedan igual (como en la API).
      const taxPercentageCode =
        sellsWithoutVat &&
        getTaxPercentage(taxCodesData?.taxCodes || [], product.taxPercentageCode) > 0
          ? '0'
          : product.taxPercentageCode;
      setItems((current) => [
        ...current,
        withTotals({
          mainCode: product.mainCode,
          description: product.name,
          quantity: 1,
          unitPrice: Number(product.unitPrice),
          discount: 0,
          productId: product.id,
          taxPercentageCode,
          subtotal: 0,
          taxBase: 0,
          taxValue: 0,
          total: 0,
        }),
      ]);
    }
    setSelectedProduct('');
    setErrors((current) => ({ ...current, items: '' }));
  };

  const handleSelectProduct = (id: string) => {
    const product = products.find((p) => p.id === id);
    if (product) addProduct(product);
  };

  // El precio editado vale solo para esta factura: el producto del catálogo no cambia.
  const updateItem = (
    index: number,
    patch: Partial<Pick<InvoiceItemWithCalc, 'quantity' | 'discount' | 'unitPrice'>>,
  ) => {
    setItems((current) =>
      current.map((item, i) => (i === index ? withTotals({ ...item, ...patch }) : item)),
    );
    setErrors((current) => ({ ...current, items: '' }));
  };

  /** Precio con IVA escrito por el usuario: se guarda la base sin IVA, con 6 decimales. */
  const updatePriceWithVat = (index: number, value: number) => {
    const ivaPercentage = ivaPercentageOf(items[index]);
    // El campo avisa al perder el foco aunque no se haya editado. Si el precio con IVA
    // es el mismo, la base se deja como está: una base escrita a mano (1.31) no debe
    // volverse 1.313043 solo por pasar por este campo.
    if (value === priceWithVat(items[index].unitPrice, ivaPercentage)) return;
    updateItem(index, { unitPrice: priceWithoutVat(value, ivaPercentage) });
  };

  const handleRemoveItem = (index: number) => {
    setItems(items.filter((_, i) => i !== index));
  };

  const normalized = items.map((i) => ({
    ...i,
    discount: i.discount ?? 0,
  }));

  // Vista previa agrupada por tarifa, como lo calculará el backend: base
  // imponible de cada tarifa y el IVA solo de las que lo cobran (> 0%).
  const ivaGroups = Array.from(
    normalized
      .reduce((groups, item) => {
        const code = item.taxPercentageCode ?? '';
        const group = groups.get(code) ?? { taxBase: 0, ivaValue: 0 };
        groups.set(code, {
          taxBase: group.taxBase + item.taxBase,
          ivaValue: group.ivaValue + item.taxValue,
        });
        return groups;
      }, new Map<string, { taxBase: number; ivaValue: number }>())
      .entries(),
  ).map(([code, amounts]) => ({
    code,
    label: getTaxLabel(taxCodesData?.taxCodes || [], code),
    chargesIva: getTaxPercentage(taxCodesData?.taxCodes || [], code) > 0,
    ...amounts,
  }));

  const totals = normalized.reduce(
    (acc, item) => ({
      subtotal: acc.subtotal + item.subtotal,
      discount: acc.discount + item.discount,
      tax: acc.tax + item.taxValue,
      total: acc.total + item.total,
    }),
    { subtotal: 0, discount: 0, tax: 0, total: 0 },
  );

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!selectedCustomer) {
      newErrors.customer = 'Selecciona un cliente';
    }

    if (!selectedEstablishment) {
      newErrors.establishment = 'Selecciona un establecimiento';
    }

    if (!selectedEmissionPoint) {
      newErrors.emissionPoint = 'Selecciona un punto de emisión';
    }

    if (!issueDate) {
      newErrors.issueDate = 'Ingresa la fecha de emisión';
    }

    if (items.length === 0) {
      newErrors.items = 'Agrega al menos un producto';
    } else if (items.some((item) => item.quantity <= 0)) {
      newErrors.items = 'La cantidad de cada producto debe ser mayor a 0';
    } else if (items.some((item) => (item.discount ?? 0) > item.subtotal)) {
      newErrors.items = 'El descuento de un producto no puede ser mayor que su subtotal';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (sendToSri: boolean = false) => {
    if (!validateForm()) {
      return;
    }

    setLoading(true);
    try {
      const invoiceData: CreateInvoiceDto = {
        issueDate,
        customerId: selectedCustomer,
        establishmentId: selectedEstablishment,
        emissionPointId: selectedEmissionPoint,
        items: items.map(
          // La tarifa de cada línea viaja al backend; los totales los recalcula él.
          ({ subtotal, taxBase, taxValue, total, ...item }) => item,
        ),
        paymentMethod,
        metadata: {
          source: 'WEB_FACTURACION',
          sendToSri, // Indicar si debe enviar al SRI
        },
      };

      await onSave(invoiceData);
      onOpenChange(false);
    } catch (error) {
      console.error('Error creating invoice:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateCustomer = async (data: CreateCustomerDto) => {
    try {
      const newCustomer = await createCustomerMutation.mutateAsync(data);
      setShowCustomerDialog(false);
      setEditingCustomer(null);
      setSelectedCustomer(newCustomer.id);
    } catch (error: any) {
      // Error handling is done in the mutation hook
      throw error;
    }
  };

  const handleUpdateCustomer = async (data: CreateCustomerDto) => {
    if (!editingCustomer) return;
    try {
      await updateCustomerMutation.mutateAsync({
        id: editingCustomer.id,
        data,
      });
      setShowCustomerDialog(false);
      setEditingCustomer(null);
    } catch (error: any) {
      // Error handling is done in the mutation hook
      throw error;
    }
  };

  const handleEditCustomer = () => {
    const customer = customers.find((c) => c.id === selectedCustomer);
    if (customer) {
      setEditingCustomer(customer);
      setShowCustomerDialog(true);
    }
  };

  const handleCreateProduct = async (data: CreateProductDto) => {
    try {
      const newProduct = await createProductMutation.mutateAsync(data);
      setShowProductDialog(false);
      addProduct(newProduct);
    } catch (error: any) {
      // Error handling is done in the mutation hook
      throw error;
    }
  };

  // Render
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="full">
        <DialogHeader>
          <DialogTitle className="text-2xl">Nueva Factura Electrónica</DialogTitle>
          <DialogDescription className="text-base">
            Complete los datos para generar la factura. Todos los campos marcados con * son
            obligatorios.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="pr-1">
          <div className="space-y-6">
            {/* Régimen RIMPE: la leyenda que sale en el comprobante y si declara IVA */}
            {rimpeLegend && (
              <div className="flex items-start gap-2 rounded-md bg-surface-container px-3 py-2 text-body-md text-on-surface">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
                <div>
                  <p className="font-medium">{rimpeLegend}</p>
                  <p className="text-on-surface-variant">
                    {sellsWithoutVat
                      ? 'No declara IVA: los productos gravados se facturan con IVA 0%.'
                      : `Declara IVA ${VAT_FILING_PERIOD_LABELS[
                          company?.vatFilingPeriod ?? 'MONTHLY'
                        ].toLowerCase()}.`}
                  </p>
                </div>
              </div>
            )}

            {/* SECCIÓN 1: Datos Generales */}
            <div className="border-b pb-4">
              <h3 className="text-lg font-semibold text-on-surface mb-4">1. Datos Generales</h3>
              <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
                {/* Cliente - Select con búsqueda */}
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="customer">Cliente *</Label>
                  <SearchableSelect
                    id="customer"
                    items={customers}
                    value={selectedCustomer}
                    onChange={(id) => {
                      setSelectedCustomer(id);
                      setErrors({ ...errors, customer: '' });
                    }}
                    getId={(c) => c.id}
                    getLabel={getCustomerDisplayName}
                    getSubLabel={(c) => c.identification}
                    placeholder="Seleccionar cliente..."
                    searchPlaceholder="Buscar por nombre, apellido o identificación..."
                    emptyMessage="No se encontraron clientes"
                    onAddNew={() => setShowCustomerDialog(true)}
                    addNewLabel="Nuevo Cliente"
                    error={!!errors.customer}
                  />
                  <FieldError message={errors.customer} />
                </div>
                {/* Customer Info Card - Mostrar cuando hay un cliente seleccionado */}
                {selectedCustomerData && (
                  <div className="mt-4">
                    <CustomerInfoCard
                      customer={selectedCustomerData}
                      onEdit={handleEditCustomer}
                      onClose={() => {
                        setSelectedCustomer('');
                        setErrors({ ...errors, customer: '' });
                      }}
                      compact={true}
                    />
                  </div>
                )}
                {/* Fecha */}
                <div className="space-y-2 md:col-span-2 lg:col-span-1">
                  <Label htmlFor="issueDate">Fecha de Emisión *</Label>
                  <Input
                    id="issueDate"
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                    aria-invalid={!!errors.issueDate}
                  />
                  <FieldError message={errors.issueDate} />
                </div>

                {/* Establecimiento */}
                <FormField
                  label="Establecimiento *"
                  htmlFor="establishment"
                  error={errors.establishment}
                  className="md:col-span-1 lg:col-span-1"
                >
                  <Select
                    value={selectedEstablishment}
                    onValueChange={(value) => {
                      setSelectedEstablishment(value);
                      setSelectedEmissionPoint('');
                    }}
                  >
                    <SelectTrigger aria-invalid={!!errors.establishment}>
                      <SelectValue placeholder="Seleccionar establecimiento" />
                    </SelectTrigger>
                    <SelectContent>
                      {establishments.map((est) => (
                        <SelectItem key={est.id} value={est.id}>
                          {est.code} - {est.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>

                {/* Punto de Emisión */}
                <FormField
                  label="Punto de Emisión *"
                  htmlFor="emissionPoint"
                  error={errors.emissionPoint}
                  className="md:col-span-1 lg:col-span-1"
                >
                  <Select
                    value={selectedEmissionPoint}
                    onValueChange={setSelectedEmissionPoint}
                    disabled={!selectedEstablishment}
                  >
                    <SelectTrigger aria-invalid={!!errors.emissionPoint}>
                      <SelectValue placeholder="Seleccionar punto" />
                    </SelectTrigger>
                    <SelectContent>
                      {emissionPoints.map((point) => (
                        <SelectItem key={point.id} value={point.id}>
                          {point.code}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>
              </div>
            </div>

            {/* SECCIÓN 2: Productos */}
            <div className="border-b pb-4">
              <h3 className="text-lg font-semibold text-on-surface mb-4">
                2. Productos y Servicios
              </h3>
              <FormField
                label="Agregar producto"
                htmlFor="product"
                error={errors.items}
                hint="Elige un producto para agregarlo. La cantidad, el precio y el descuento se cambian en la tabla; el precio que cambies vale solo para esta factura."
                className="mb-4"
              >
                <SearchableSelect
                  id="product"
                  items={products}
                  value={selectedProduct}
                  onChange={handleSelectProduct}
                  getId={(p) => p.id}
                  getLabel={(p) => p.name}
                  getSubLabel={(p) => `${formatCurrency(Number(p.unitPrice))}`}
                  placeholder="Buscar y agregar producto..."
                  searchPlaceholder="Buscar producto..."
                  emptyMessage="No se encontraron productos"
                  onAddNew={() => setShowProductDialog(true)}
                  addNewLabel="Nuevo Producto"
                  error={!!errors.items}
                />
              </FormField>

              {/* Items List - Responsive: Cards on mobile, Table on desktop */}
              {items.length > 0 && (
                <>
                  {/* Mobile View - Cards */}
                  <div className="md:hidden space-y-3">
                    {normalized.map((item, index) => (
                      <div
                        key={index}
                        className="border rounded-lg p-4 bg-surface-container-lowest shadow-sm"
                      >
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex-1 min-w-0">
                            <h4 className="font-semibold text-on-surface mb-1 truncate">
                              {item.description}
                            </h4>
                          </div>
                          <IconButton
                            label="Quitar producto"
                            tone="destructive"
                            onClick={() => handleRemoveItem(index)}
                            className="-mr-1 -mt-1"
                          >
                            <Trash2 />
                          </IconButton>
                        </div>

                        <div className="mb-3 grid grid-cols-2 gap-2">
                          <FormField label="P. unit. sin IVA" htmlFor={`price-m-${index}`}>
                            <NumberInput
                              id={`price-m-${index}`}
                              value={item.unitPrice}
                              onChange={(value) => updateItem(index, { unitPrice: value })}
                              allowDecimals
                              decimalPlaces={UNIT_PRICE_DECIMALS}
                              minDecimalPlaces={2}
                              min={0}
                            />
                          </FormField>
                          <FormField label="P. unit. con IVA" htmlFor={`price-vat-m-${index}`}>
                            <NumberInput
                              id={`price-vat-m-${index}`}
                              value={priceWithVat(item.unitPrice, ivaPercentageOf(item))}
                              onChange={(value) => updatePriceWithVat(index, value)}
                              allowDecimals
                              decimalPlaces={2}
                              min={0}
                            />
                          </FormField>
                          <FormField label="Cantidad" htmlFor={`quantity-m-${index}`}>
                            <NumberInput
                              id={`quantity-m-${index}`}
                              value={item.quantity}
                              onChange={(value) => updateItem(index, { quantity: value })}
                              allowDecimals
                              decimalPlaces={3}
                              min={0}
                            />
                          </FormField>
                          <FormField label="Descuento ($)" htmlFor={`discount-m-${index}`}>
                            <NumberInput
                              id={`discount-m-${index}`}
                              value={item.discount}
                              onChange={(value) => updateItem(index, { discount: value })}
                              allowDecimals
                              decimalPlaces={2}
                              min={0}
                            />
                          </FormField>
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-sm">
                          <div>
                            <span className="text-on-surface-variant">Subtotal:</span>
                            <span className="ml-1 font-medium">
                              {formatCurrency(item.subtotal)}
                            </span>
                          </div>
                          <div>
                            <span className="text-on-surface-variant">IVA:</span>
                            <span className="ml-1 font-medium">
                              {formatCurrency(item.taxValue)}
                            </span>
                          </div>
                          <div>
                            <span className="text-on-surface-variant">Total:</span>
                            <span className="ml-1 font-bold text-primary">
                              {formatCurrency(item.total)}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Desktop View - Table */}
                  <div className="hidden md:block border rounded-lg overflow-hidden">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Producto</TableHead>
                          <TableHead className="text-right">Cantidad</TableHead>
                          <TableHead className="text-right">P. unit. sin IVA</TableHead>
                          <TableHead className="text-right">P. unit. con IVA</TableHead>
                          <TableHead className="text-right">Desc.</TableHead>
                          <TableHead className="text-right">Subtotal</TableHead>
                          <TableHead className="text-right">IVA</TableHead>
                          <TableHead className="text-right">Total</TableHead>
                          <TableHead></TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {normalized.map((item, index) => (
                          <TableRow key={index}>
                            <TableCell>{item.description}</TableCell>
                            <TableCell className="text-right">
                              <NumberInput
                                aria-label={`Cantidad de ${item.description}`}
                                value={item.quantity}
                                onChange={(value) => updateItem(index, { quantity: value })}
                                allowDecimals
                                decimalPlaces={3}
                                min={0}
                                className="ml-auto w-24 text-right"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <NumberInput
                                aria-label={`Precio unitario sin IVA de ${item.description}`}
                                value={item.unitPrice}
                                onChange={(value) => updateItem(index, { unitPrice: value })}
                                allowDecimals
                                decimalPlaces={UNIT_PRICE_DECIMALS}
                                minDecimalPlaces={2}
                                min={0}
                                className="ml-auto w-28 text-right"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <NumberInput
                                aria-label={`Precio unitario con IVA de ${item.description}`}
                                value={priceWithVat(item.unitPrice, ivaPercentageOf(item))}
                                onChange={(value) => updatePriceWithVat(index, value)}
                                allowDecimals
                                decimalPlaces={2}
                                min={0}
                                className="ml-auto w-24 text-right"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <NumberInput
                                aria-label={`Descuento de ${item.description}`}
                                value={item.discount}
                                onChange={(value) => updateItem(index, { discount: value })}
                                allowDecimals
                                decimalPlaces={2}
                                min={0}
                                className="ml-auto w-24 text-right"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              {formatCurrency(item.subtotal)}
                            </TableCell>
                            <TableCell className="text-right">
                              {formatCurrency(item.taxValue)}
                            </TableCell>
                            <TableCell className="text-right font-medium">
                              {formatCurrency(item.total)}
                            </TableCell>
                            <TableCell>
                              <IconButton
                                label="Quitar producto"
                                tone="destructive"
                                onClick={() => handleRemoveItem(index)}
                              >
                                <Trash2 />
                              </IconButton>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </>
              )}

              {/* RESUMEN DE TOTALES - Más visible y claro */}
              {items.length > 0 && (
                <div className="mt-4 bg-surface-container-lowest border-2 border-primary/20 rounded-lg shadow-md overflow-hidden lg:max-w-md lg:ml-auto">
                  <div className="bg-primary/5 px-4 py-2 border-b border-primary/20">
                    <h3 className="font-semibold text-primary text-sm uppercase tracking-wide">
                      Resumen de Factura
                    </h3>
                  </div>
                  <div className="p-4 lg:p-6 space-y-3">
                    <div className="flex justify-between items-center text-base">
                      <span className="text-on-surface-variant">Subtotal (Base):</span>
                      <span className="font-semibold text-lg">
                        {formatCurrency(totals.subtotal)}
                      </span>
                    </div>

                    {totals.discount > 0 && (
                      <div className="flex justify-between items-center text-base text-error">
                        <span>Descuento:</span>
                        <span className="font-semibold text-lg">
                          -{formatCurrency(totals.discount)}
                        </span>
                      </div>
                    )}

                    <div className="space-y-3 border-t border-dashed border-outline-variant pt-3">
                      {ivaGroups.map((group) => (
                        <div
                          key={group.code}
                          className="flex justify-between items-center text-base"
                        >
                          <span className="text-on-surface font-medium">
                            Subtotal {group.label}:
                          </span>
                          <span className="font-semibold text-lg">
                            {formatCurrency(group.taxBase)}
                          </span>
                        </div>
                      ))}
                    </div>

                    {ivaGroups
                      .filter((group) => group.chargesIva)
                      .map((group) => (
                        <div
                          key={group.code}
                          className="flex justify-between items-center text-base"
                        >
                          <span className="text-on-surface-variant">{group.label}:</span>
                          <span className="font-semibold text-lg text-primary">
                            {formatCurrency(group.ivaValue)}
                          </span>
                        </div>
                      ))}

                    <div className="flex justify-between items-center border-t-2 border-primary/30 pt-4 mt-4">
                      <span className="text-xl font-bold text-primary uppercase">
                        Total a Pagar:
                      </span>
                      <span className="text-3xl font-bold text-primary">
                        {formatCurrency(totals.total)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* SECCIÓN 3: Forma de Pago */}
          <div>
            <h3 className="text-lg font-semibold text-on-surface mb-4">3. Forma de Pago</h3>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="paymentMethod" className="text-base font-semibold">
                  Forma de Pago *
                </Label>
                <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                  <SelectTrigger className="h-12 text-base">
                    <SelectValue>
                      {PAYMENT_METHODS.find((m) => m.code === paymentMethod)?.label ||
                        'Seleccionar forma de pago'}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {PAYMENT_METHODS.map((method) => (
                      <SelectItem key={method.code} value={method.code} className="py-3">
                        <div className="flex flex-col">
                          <span className="font-medium">{method.label}</span>
                          <span className="text-xs text-on-surface-variant">
                            {method.description}
                          </span>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-on-surface-variant mt-1">
                  Cómo te paga el cliente. Sale en la factura electrónica y en el RIDE.
                </p>
              </div>
            </div>
          </div>
        </DialogBody>

        <DialogFooter className="gap-2 sm:gap-3 mt-6">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={loading}
            className="sm:px-6"
          >
            Cancelar
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => handleSubmit(false)}
            disabled={loading}
            className="sm:px-6"
          >
            {loading ? 'Guardando...' : 'Guardar Borrador'}
          </Button>
          <Button
            type="button"
            onClick={() => handleSubmit(true)}
            disabled={loading}
            className="sm:px-6"
          >
            {loading ? 'Procesando...' : 'Firmar y Enviar al SRI'}
          </Button>
        </DialogFooter>

        {/* Nested Dialogs */}
        <CustomerDialog
          open={showCustomerDialog}
          onOpenChange={(open) => {
            setShowCustomerDialog(open);
            if (!open) setEditingCustomer(null);
          }}
          onSave={editingCustomer ? handleUpdateCustomer : handleCreateCustomer}
          customer={editingCustomer || undefined}
        />

        <ProductDialog
          open={showProductDialog}
          onOpenChange={setShowProductDialog}
          onSave={handleCreateProduct}
        />
      </DialogContent>
    </Dialog>
  );
}
